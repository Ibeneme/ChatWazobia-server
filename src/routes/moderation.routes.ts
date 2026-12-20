import { Router } from 'express';
import { z } from 'zod';

import { authenticate, userIdOf } from '../middleware/auth';
import { parseBody, parseParams } from '../middleware/validate';
import { REPORT_REASONS } from '../models/Moderation';
import { block, listBlocked, markWarningsRead, myWarnings, report, unblock } from '../services/moderation';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();
router.use(authenticate);
const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const userParams = z.object({ userId: objectId });

/** GET /api/moderation/blocked → people I blocked. */
router.get('/blocked', asyncHandler(async (req, res) => sendSuccess(res, 'Blocked', { users: await listBlocked(userIdOf(req)) })));

/** POST /api/moderation/blocked/:userId → block; DELETE → unblock. */
router.post(
  '/blocked/:userId',
  asyncHandler(async (req, res) => {
    await block(userIdOf(req), parseParams(req, userParams).userId);
    sendSuccess(res, 'Blocked');
  }),
);
router.delete(
  '/blocked/:userId',
  asyncHandler(async (req, res) => {
    await unblock(userIdOf(req), parseParams(req, userParams).userId);
    sendSuccess(res, 'Unblocked');
  }),
);

/** POST /api/moderation/reports { userId | messageId, reason, note? } → report a person or flag a message. */
router.post(
  '/reports',
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z
        .object({
          userId: objectId.optional(),
          messageId: z.string().min(8).max(64).optional(),
          groupId: objectId.optional(),
          reason: z.enum(REPORT_REASONS),
          note: z.string().max(500).optional(),
        })
        .refine((value) => Boolean(value.userId || value.messageId || value.groupId)),
    );
    await report(userIdOf(req), body);
    sendSuccess(res, 'Reported');
  }),
);

/** GET /api/moderation/warnings → my warnings; POST /warnings/read marks them read. */
router.get('/warnings', asyncHandler(async (req, res) => sendSuccess(res, 'Warnings', { warnings: await myWarnings(userIdOf(req)) })));
router.post(
  '/warnings/read',
  asyncHandler(async (req, res) => {
    await markWarningsRead(userIdOf(req));
    sendSuccess(res, 'Read');
  }),
);

export default router;
