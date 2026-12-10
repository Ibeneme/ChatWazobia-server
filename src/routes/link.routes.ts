import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../middleware/auth';
import { parseQuery } from '../middleware/validate';
import { getLinkPreview } from '../services/linkPreview';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();

/** GET /api/link-preview?url=… → OpenGraph title, description, image and domain. */
router.get(
  '/',
  authenticate,
  asyncHandler(async (req, res) => {
    const { url } = parseQuery(req, z.object({ url: z.string().url().max(2000).refine((value) => /^https?:\/\//i.test(value), 'Only web links') }));
    sendSuccess(res, 'Link preview', { preview: await getLinkPreview(url) });
  }),
);

export default router;
