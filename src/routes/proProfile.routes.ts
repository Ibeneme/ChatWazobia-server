import { Router } from 'express';
import { z } from 'zod';

import { authenticate, userIdOf } from '../middleware/auth';
import { parseBody } from '../middleware/validate';
import { ProProfileModel, toProProfileDto } from '../models/ProProfile';
import { UserModel } from '../models/User';
import type { PublicProProfile } from '../types/shared';
import { normalizeHandle } from '../utils/handle';
import { notFound } from '../utils/errors';
import { normalizePhone } from '../utils/phone';
import { asyncHandler, sendSuccess } from '../utils/response';

const webUrl = z
  .string()
  .trim()
  .max(300)
  .transform((value) => (/^https?:\/\//i.test(value) ? value : `https://${value}`))
  .pipe(z.string().url());

const profileSchema = z.object({
  title: z.string().trim().min(1).max(80),
  bio: z.string().trim().max(500).default(''),
  website: webUrl.nullable().default(null),
  socials: z.array(z.object({ label: z.string().trim().min(1).max(30), url: webUrl })).max(10).default([]),
  phone: z.string().trim().max(20).nullable().default(null),
  email: z.string().trim().email().max(120).nullable().default(null),
  fields: z.array(z.object({ label: z.string().trim().min(1).max(30), value: z.string().trim().min(1).max(200) })).max(15).default([]),
});

/** A person's profile with their name and picture, or null when they have none. */
export async function publicProfileOf(userId: string): Promise<PublicProProfile | null> {
  const [profile, user] = await Promise.all([ProProfileModel.findOne({ userId }), UserModel.findById(userId).select('username handle profilePictureUrl')]);
  if (!profile || !user) return null;
  return { ...toProProfileDto(profile), userId, name: user.username ?? '', handle: user.handle ?? null, profilePictureUrl: user.profilePictureUrl ?? null };
}

/** Signed-in routes: /api/pro-profile */
export const proProfileRouter = Router();
proProfileRouter.use(authenticate);

proProfileRouter.get(
  '/me',
  asyncHandler(async (req, res) => {
    sendSuccess(res, 'Profile', { profile: await publicProfileOf(userIdOf(req)) });
  }),
);

proProfileRouter.put(
  '/me',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const body = parseBody(req, profileSchema);
    const phone = body.phone ? (normalizePhone(body.phone) ?? body.phone) : null;
    await ProProfileModel.findOneAndUpdate({ userId }, { $set: { ...body, phone, userId } }, { upsert: true, runValidators: true });
    sendSuccess(res, 'Profile saved', { profile: await publicProfileOf(userId) });
  }),
);

proProfileRouter.delete(
  '/me',
  asyncHandler(async (req, res) => {
    await ProProfileModel.deleteOne({ userId: userIdOf(req) });
    sendSuccess(res, 'Profile removed');
  }),
);

proProfileRouter.get(
  '/:userId',
  asyncHandler(async (req, res) => {
    const userId = String(req.params.userId ?? '');
    const profile = /^[a-f0-9]{24}$/i.test(userId) ? await publicProfileOf(userId) : null;
    if (!profile) throw notFound('USER_NOT_FOUND', 'This profile is not available.');
    sendSuccess(res, 'Profile', { profile });
  }),
);

/** Open route for the website page an NFC tap opens: /api/public/profiles/:key (@username or id). */
export const publicProfileRouter = Router();
publicProfileRouter.get(
  '/:key',
  asyncHandler(async (req, res) => {
    const key = String(req.params.key ?? '');
    let userId: string | null = /^[a-f0-9]{24}$/i.test(key) ? key : null;
    if (!userId) {
      const handle = normalizeHandle(key);
      const user = handle ? await UserModel.findOne({ handle }).select('_id') : null;
      userId = user ? String(user._id) : null;
    }
    const profile = userId ? await publicProfileOf(userId) : null;
    if (!profile) throw notFound('USER_NOT_FOUND', 'This profile is not available.');
    res.setHeader('Cache-Control', 'public, max-age=60');
    sendSuccess(res, 'Profile', { profile });
  }),
);
