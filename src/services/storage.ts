import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { env } from '../config/env';
import { logger } from '../utils/logger';

export interface StoredFile {
  url: string;
  path: string;
  mimeType: string;
  size: number;
}

interface StorageDriver {
  readonly name: string;
  save(objectPath: string, data: Buffer, mimeType: string): Promise<string>;
  read(objectPath: string): Promise<Buffer>;
  remove(objectPath: string): Promise<void>;
}

export const LOCAL_UPLOAD_DIR = path.resolve(process.cwd(), 'uploads');

/** Rejects anything that could escape the storage root. */
function assertSafePath(objectPath: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9/_.-]*$/.test(objectPath) || objectPath.includes('..')) {
    throw new Error(`Unsafe storage path: ${objectPath}`);
  }
}

function createLocalDriver(): StorageDriver {
  return {
    name: 'local',
    async save(objectPath, data) {
      const target = path.join(LOCAL_UPLOAD_DIR, objectPath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, data);
      return `${env.publicBaseUrl}/uploads/${objectPath}`;
    },
    read: (objectPath) => fs.readFile(path.join(LOCAL_UPLOAD_DIR, objectPath)),
    async remove(objectPath) {
      await fs.rm(path.join(LOCAL_UPLOAD_DIR, objectPath), { force: true });
    },
  };
}

interface B2Session {
  apiUrl: string;
  downloadUrl: string;
  token: string;
}

interface B2UploadTarget {
  uploadUrl: string;
  token: string;
}

class B2Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(`Backblaze B2 ${status} ${code}: ${message}`);
  }
}

/** Backblaze B2 through its native API. Needs no SDK: Node's fetch is enough. */
function createB2Driver(): StorageDriver {
  const keyId = env.B2_KEY_ID as string;
  const applicationKey = env.B2_APPLICATION_KEY as string;
  const bucketId = env.B2_BUCKET_ID as string;
  const bucketName = env.B2_BUCKET_NAME as string;

  let session: Promise<B2Session> | null = null;
  const idleUploadTargets: B2UploadTarget[] = [];

  async function parse<T>(response: Response): Promise<T> {
    if (response.ok) return (await response.json()) as T;
    const body = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
    throw new B2Error(response.status, body.code ?? 'unknown', body.message ?? response.statusText);
  }

  function authorize(): Promise<B2Session> {
    if (!session) {
      session = (async () => {
        const response = await fetch('https://api.backblazeb2.com/b2api/v3/b2_authorize_account', {
          headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${applicationKey}`).toString('base64')}` },
        });
        const body = await parse<{
          authorizationToken: string;
          apiInfo: { storageApi: { apiUrl: string; downloadUrl: string } };
        }>(response);
        return {
          apiUrl: body.apiInfo.storageApi.apiUrl,
          downloadUrl: body.apiInfo.storageApi.downloadUrl,
          token: body.authorizationToken,
        };
      })();
      session.catch(() => {
        session = null;
      });
    }
    return session;
  }

  /** Calls a B2 API operation, authorizing again once if the token has expired. */
  async function call<T>(operation: string, payload: object, retried = false): Promise<T> {
    const { apiUrl, token } = await authorize();
    try {
      return await parse<T>(
        await fetch(`${apiUrl}/b2api/v3/${operation}`, {
          method: 'POST',
          headers: { Authorization: token, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      );
    } catch (error) {
      if (!retried && error instanceof B2Error && error.status === 401) {
        session = null;
        return call<T>(operation, payload, true);
      }
      throw error;
    }
  }

  /**
   * B2 lets an upload URL carry one upload at a time, so each upload checks one out of this pool
   * (or asks for a new one) and hands it back when done. A failed URL is dropped, not returned.
   */
  async function checkOutUploadTarget(): Promise<B2UploadTarget> {
    const idle = idleUploadTargets.pop();
    if (idle) return idle;
    const body = await call<{ uploadUrl: string; authorizationToken: string }>('b2_get_upload_url', { bucketId });
    return { uploadUrl: body.uploadUrl, token: body.authorizationToken };
  }

  /** B2 file names are percent-encoded per segment; slashes stay as they are. */
  const encodeName = (objectPath: string) => objectPath.split('/').map(encodeURIComponent).join('/');

  async function upload(objectPath: string, data: Buffer, mimeType: string, attempt = 0): Promise<void> {
    const target = await checkOutUploadTarget();
    const response = await fetch(target.uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: target.token,
        'X-Bz-File-Name': encodeName(objectPath),
        'Content-Type': mimeType,
        'Content-Length': String(data.length),
        'X-Bz-Content-Sha1': crypto.createHash('sha1').update(data).digest('hex'),
        'X-Bz-Info-b2-cache-control': encodeURIComponent('public, max-age=31536000, immutable'),
      },
      body: new Uint8Array(data),
    }).catch((error: unknown) => {
      // A dropped connection also means this upload URL should not be reused.
      throw error;
    });
    if (response.ok) {
      if (idleUploadTargets.length < 8) idleUploadTargets.push(target);
      return;
    }
    const error = await parse<never>(response).catch((reason: unknown) => reason);
    // B2 asks clients to fetch a fresh upload URL when one is busy, expired or failing.
    const busy = error instanceof B2Error && error.code === 'auth_token_limit';
    if (busy || response.status === 401 || response.status === 408 || response.status === 429 || response.status >= 500) {
      if (response.status === 401) session = null;
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
        return upload(objectPath, data, mimeType, attempt + 1);
      }
    }
    throw error;
  }

  return {
    name: 'b2',
    async save(objectPath, data, mimeType) {
      await upload(objectPath, data, mimeType);
      const { downloadUrl } = await authorize();
      return `${downloadUrl}/file/${encodeURIComponent(bucketName)}/${encodeName(objectPath)}`;
    },
    async read(objectPath) {
      const { downloadUrl, token } = await authorize();
      const response = await fetch(`${downloadUrl}/file/${encodeURIComponent(bucketName)}/${encodeName(objectPath)}`, {
        headers: { Authorization: token },
      });
      if (!response.ok) await parse<never>(response);
      return Buffer.from(await response.arrayBuffer());
    },
    async remove(objectPath) {
      const listing = await call<{ files: { fileName: string; fileId: string }[] }>('b2_list_file_versions', {
        bucketId,
        startFileName: objectPath,
        prefix: objectPath,
        maxFileCount: 100,
      });
      for (const file of listing.files.filter((entry) => entry.fileName === objectPath)) {
        await call('b2_delete_file_version', { fileName: file.fileName, fileId: file.fileId });
      }
    },
  };
}

let driverPromise: Promise<StorageDriver> | null = null;

function getDriver(): Promise<StorageDriver> {
  if (!driverPromise) {
    driverPromise = Promise.resolve(env.storageConfigured ? createB2Driver() : createLocalDriver());
    void driverPromise.then((driver) => {
      if (driver.name === 'local') {
        logger.warn(`Backblaze B2 is not configured. Uploads are stored on disk in ${LOCAL_UPLOAD_DIR}.`);
      } else {
        logger.info(`Uploads are stored in Backblaze B2 bucket ${env.B2_BUCKET_NAME}.`);
      }
    });
  }
  return driverPromise;
}

export async function initStorage(): Promise<string> {
  return (await getDriver()).name;
}

export async function saveFile(objectPath: string, data: Buffer, mimeType: string): Promise<StoredFile> {
  assertSafePath(objectPath);
  const driver = await getDriver();
  const url = await driver.save(objectPath, data, mimeType);
  return { url, path: objectPath, mimeType, size: data.length };
}

export async function readFile(objectPath: string): Promise<Buffer> {
  assertSafePath(objectPath);
  return (await getDriver()).read(objectPath);
}

export async function removeFile(objectPath: string): Promise<void> {
  assertSafePath(objectPath);
  await (await getDriver()).remove(objectPath);
}
