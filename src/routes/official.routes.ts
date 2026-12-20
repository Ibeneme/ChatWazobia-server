import { Router } from 'express';
import { z } from 'zod';

import { authenticate, userIdOf } from '../middleware/auth';
import { parseQuery } from '../middleware/validate';
import { markSeen, messagesFor, summaryFor } from '../services/official';
import { asyncHandler, sendSuccess } from '../utils/response';

/** The official ChatWazobia AI chat, read-only for everyone. */
const router = Router();
router.use(authenticate);

/** GET /api/official → whether I see it, its last message and my unread count. */
router.get('/', asyncHandler(async (req, res) => sendSuccess(res, 'Official', await summaryFor(userIdOf(req)))));

/** GET /api/official/messages?before= → newest first, 50 at a time. */
router.get(
  '/messages',
  asyncHandler(async (req, res) => {
    const { before } = parseQuery(req, z.object({ before: z.string().datetime().optional() }));
    sendSuccess(res, 'Messages', { messages: await messagesFor(userIdOf(req), before) });
  }),
);

/** POST /api/official/read → marks everything as seen. */
router.post(
  '/read',
  asyncHandler(async (req, res) => {
    await markSeen(userIdOf(req));
    sendSuccess(res, 'Seen', null);
  }),
);

export default router;
