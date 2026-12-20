import { Router, type Request } from 'express';
import { z } from 'zod';

import { authenticate, userIdOf } from '../middleware/auth';
import { parseQuery } from '../middleware/validate';
import { markSeen, messagesFor, OFFICIAL_NAME, summaryFor } from '../services/official';
import { appVersionOf, atLeast, FEATURE_VERSIONS } from '../utils/appVersion';
import { notFound } from '../utils/errors';
import { asyncHandler, sendSuccess } from '../utils/response';

/** The official ChatWazobia AI chat, read-only for everyone. */
const router = Router();
router.use(authenticate);

/** GET /api/official → whether I see it, its last message and my unread count. */
// Builds before 1.2.0 have no screen for it: they never see the chat.
const tooOld = (req: Request) => !atLeast(appVersionOf(req), FEATURE_VERSIONS.official);

router.get(
  '/',
  asyncHandler(async (req, res) =>
    sendSuccess(res, 'Official', tooOld(req) ? { visible: false, name: OFFICIAL_NAME, last: null, unread: 0 } : await summaryFor(userIdOf(req))),
  ),
);

/** GET /api/official/messages?before= → newest first, 50 at a time. */
router.get(
  '/messages',
  asyncHandler(async (req, res) => {
    if (tooOld(req)) throw notFound('NOT_FOUND', 'Update the app to see this.');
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
