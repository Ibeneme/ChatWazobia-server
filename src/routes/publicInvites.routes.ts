import { Router } from 'express';
import { z } from 'zod';

import { parseParams } from '../middleware/validate';
import { publicGroupInvite } from '../services/groups';
import { publicCallInvite } from '../services/schedule';
import { asyncHandler, sendSuccess } from '../utils/response';

/** For the website's "Open in the app" page: what an invite link is, without signing in. */
const router = Router();
const codeParams = z.object({ code: z.string().regex(/^[A-Za-z0-9_-]{6,40}$/) });

/** GET /api/public/invites/group/:code → the group's name, photo and size. */
router.get(
  '/group/:code',
  asyncHandler(async (req, res) => sendSuccess(res, 'Group invite', await publicGroupInvite(parseParams(req, codeParams).code))),
);

/** GET /api/public/invites/call/:code → who invites you to a call, and when. */
router.get(
  '/call/:code',
  asyncHandler(async (req, res) => sendSuccess(res, 'Call invite', await publicCallInvite(parseParams(req, codeParams).code))),
);

export default router;
