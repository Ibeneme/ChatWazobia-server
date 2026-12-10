import { Router } from 'express';
import { z } from 'zod';

import { authenticate, userIdOf } from '../middleware/auth';
import { parseQuery } from '../middleware/validate';
import { UserModel } from '../models/User';
import type { UserLookup } from '../types/shared';
import { normalizeHandle } from '../utils/handle';
import { normalizePhone } from '../utils/phone';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();
router.use(authenticate);

type Row = { _id: unknown; username?: string; handle?: string | null; profilePictureUrl?: string | null };
const toLookup = (user: Row): UserLookup => ({
  _id: String(user._id),
  name: user.username ?? '',
  handle: user.handle ?? null,
  profilePictureUrl: user.profilePictureUrl ?? null,
});

/** GET /api/users/handle-available?handle=… */
router.get(
  '/handle-available',
  asyncHandler(async (req, res) => {
    const { handle: raw } = parseQuery(req, z.object({ handle: z.string().max(21) }));
    const handle = normalizeHandle(raw);
    const taken = handle ? await UserModel.exists({ handle, _id: { $ne: userIdOf(req) } }) : null;
    sendSuccess(res, 'Username check', { handle, valid: handle !== null, available: handle !== null && !taken });
  }),
);

/** GET /api/users/lookup?q=… → people by @username (prefix) or exact phone number. */
router.get(
  '/lookup',
  asyncHandler(async (req, res) => {
    const { q } = parseQuery(req, z.object({ q: z.string().trim().min(1).max(40) }));
    const me = userIdOf(req);
    const fields = 'username handle profilePictureUrl';
    const results: UserLookup[] = [];
    const phone = /^[+\d][\d\s()-]{5,}$/.test(q) ? normalizePhone(q) : null;
    if (phone) {
      const user = await UserModel.findOne({ phoneNumber: phone, _id: { $ne: me } }).select(fields).lean<Row>();
      if (user) results.push(toLookup(user));
    } else {
      const prefix = q.replace(/^@/, '').toLowerCase();
      if (/^[a-z0-9_]{2,20}$/.test(prefix)) {
        const users = await UserModel.find({ handle: { $regex: `^${prefix}` }, _id: { $ne: me } })
          .select(fields)
          .limit(10)
          .lean<Row[]>();
        results.push(...users.map(toLookup));
      }
    }
    sendSuccess(res, 'People', { users: results });
  }),
);

export default router;
