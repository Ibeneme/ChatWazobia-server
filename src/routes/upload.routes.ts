import crypto from 'crypto';
import { Router } from 'express';
import { z } from 'zod';
import { authenticate, userIdOf } from '../middleware/auth';
import { uploadLimiter } from '../middleware/rateLimit';
import { uploadSingle, validateUpload } from '../middleware/upload';
import { parseBody } from '../middleware/validate';
import { UploadModel } from '../models/Upload';
import { saveFile } from '../services/storage';
import { probeVideo, videoPoster } from '../services/video';
import { badRequest } from '../utils/errors';
import type { UploadResult } from '../types/shared';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();

const FOLDERS = { image: 'image', voice: 'voice', avatar: 'avatar', video: 'video' } as const;

/** Longest video accepted, so analysis and storage stay bounded. */
const MAX_VIDEO_MS = 3 * 60_000;

router.post(
  '/',
  authenticate,
  uploadLimiter,
  uploadSingle,
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const { kind } = parseBody(req, z.object({ kind: z.enum(['image', 'voice', 'avatar', 'video']) }));
    const { extension, mimeType } = validateUpload(kind, req.file);
    const data = req.file?.buffer ?? Buffer.alloc(0);
    const id = crypto.randomUUID();

    if (kind === 'video') {
      const info = await probeVideo(data);
      if (info.durationMs <= 0) throw badRequest('UPLOAD_INVALID', 'This video could not be read.');
      if (info.durationMs > MAX_VIDEO_MS) throw badRequest('UPLOAD_TOO_LARGE', 'Videos can be up to 3 minutes long.');
      const poster = await saveFile(`video/${userId}/${id}-poster.jpg`, await videoPoster(data), 'image/jpeg');
      const stored = await saveFile(`video/${userId}/${id}.${extension}`, data, mimeType);
      const details = { posterUrl: poster.url, durationMs: info.durationMs, width: info.width, height: info.height };
      await UploadModel.create({ userId, kind, ...stored, ...details, posterPath: poster.path });
      const result: UploadResult = { ...stored, ...details };
      sendSuccess(res, 'File uploaded', result, 201);
      return;
    }

    const stored = await saveFile(`${FOLDERS[kind]}/${userId}/${id}.${extension}`, data, mimeType);
    await UploadModel.create({ userId, kind, ...stored });
    const result: UploadResult = stored;
    sendSuccess(res, 'File uploaded', result, 201);
  }),
);

export default router;
