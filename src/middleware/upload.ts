import multer from 'multer';
import type { UploadKind } from '../types/shared';
import { badRequest } from '../utils/errors';

const MB = 1024 * 1024;

interface KindRule {
  maxBytes: number;
  /** Accepted MIME type -> stored file extension. */
  types: Record<string, string>;
}

const IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heic',
};

const VIDEO_TYPES: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/3gpp': '3gp',
};

export const UPLOAD_RULES: Record<UploadKind, KindRule> = {
  video: { maxBytes: 60 * MB, types: VIDEO_TYPES },
  image: { maxBytes: 10 * MB, types: IMAGE_TYPES },
  avatar: { maxBytes: 5 * MB, types: IMAGE_TYPES },
  voice: {
    maxBytes: 15 * MB,
    types: {
      'audio/mp4': 'm4a',
      'audio/m4a': 'm4a',
      'audio/x-m4a': 'm4a',
      'audio/aac': 'aac',
      'audio/mpeg': 'mp3',
      'audio/wav': 'wav',
      'audio/x-wav': 'wav',
      'audio/webm': 'webm',
      'audio/3gpp': '3gp',
      'audio/x-caf': 'caf',
    },
  },
};

/** In-memory upload capped at the largest per-kind limit; each kind is checked again in the route. */
export const uploadSingle = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: Math.max(...Object.values(UPLOAD_RULES).map((rule) => rule.maxBytes)), files: 1, fields: 10 },
}).single('file');

const startsWith = (data: Buffer, bytes: number[], offset = 0) => bytes.every((byte, index) => data[offset + index] === byte);
const asciiAt = (data: Buffer, offset: number, length: number) => data.subarray(offset, offset + length).toString('latin1');

/** Checks the file's leading bytes so a renamed file cannot pose as media. */
function looksLike(kind: UploadKind, data: Buffer): boolean {
  if (data.length < 12) return false;
  const isoBox = asciiAt(data, 4, 4) === 'ftyp';
  if (kind === 'video') {
    // MP4 / MOV / 3GP all start with an ISO box; older QuickTime files may open with another atom.
    return isoBox || ['moov', 'wide', 'mdat', 'free', 'skip'].includes(asciiAt(data, 4, 4));
  }
  if (kind === 'voice') {
    return (
      isoBox || // m4a / mp4 / 3gp
      asciiAt(data, 0, 4) === 'RIFF' ||
      asciiAt(data, 0, 4) === 'caff' ||
      asciiAt(data, 0, 3) === 'ID3' ||
      startsWith(data, [0x1a, 0x45, 0xdf, 0xa3]) || // webm
      (data[0] === 0xff && ((data[1] ?? 0) & 0xe0) === 0xe0) // mp3 / aac frame sync
    );
  }
  return (
    startsWith(data, [0xff, 0xd8, 0xff]) ||
    startsWith(data, [0x89, 0x50, 0x4e, 0x47]) ||
    (asciiAt(data, 0, 4) === 'RIFF' && asciiAt(data, 8, 4) === 'WEBP') ||
    isoBox // heic
  );
}

export function validateUpload(kind: UploadKind, file: Express.Multer.File | undefined): { extension: string; mimeType: string } {
  if (!file) throw badRequest('UPLOAD_INVALID', 'No file was uploaded.');
  const rule = UPLOAD_RULES[kind];
  const mimeType = file.mimetype.toLowerCase().split(';')[0] ?? '';
  const extension = rule.types[mimeType];
  if (!extension) throw badRequest('UPLOAD_INVALID', `Unsupported file type: ${mimeType || 'unknown'}.`);
  if (file.size > rule.maxBytes) throw badRequest('UPLOAD_TOO_LARGE', 'File is too large.');
  if (!looksLike(kind, file.buffer)) throw badRequest('UPLOAD_INVALID', 'The file content does not match its type.');
  return { extension, mimeType: kind === 'voice' && extension === 'm4a' ? 'audio/mp4' : mimeType };
}
