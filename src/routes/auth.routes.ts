import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import { APP_LANGUAGES, isSupportedLanguage } from '../config/languages';
import { authenticate, userIdOf } from '../middleware/auth';
import { authLimiter, otpLimiter } from '../middleware/rateLimit';
import { parseBody } from '../middleware/validate';
import { UploadModel } from '../models/Upload';
import { UserModel, toUserDto, type UserDoc } from '../models/User';
import { deleteAccount } from '../services/account';
import { linkNewUserToContacts, refreshSharedCards } from '../services/chat';
import { generateAndSendOtp, verifyOtp } from '../services/otp';
import { removePushToken } from '../services/push';
import { generateAccessToken, issueRefreshToken, revokeRefreshToken, rotateRefreshToken } from '../services/token';
import { disconnectUser, emitToUser } from '../socket/hub';
import type { AuthSession } from '../types/shared';
import { badRequest, notFound, unauthorized } from '../utils/errors';
import { normalizeHandle } from '../utils/handle';
import { legacyForms, normalizePhone } from '../utils/phone';
import { asyncHandler, sendSuccess } from '../utils/response';
import { confirmChange, removeEmail, startChange } from '../services/contactChange';

const router = Router();

const phoneSchema = z.object({ phoneNumber: z.string().trim().min(7).max(20) });
const verifySchema = phoneSchema.extend({ otp: z.string().trim().regex(/^\d{6}$/, 'OTP must be 6 digits') });
const refreshSchema = z.object({ refreshToken: z.string().min(20) });
const logoutSchema = refreshSchema.extend({ pushToken: z.string().max(300).optional() });
/** A conversation id as the app sends it: a group's "g" + id, or a one-to-one chat id. */
const chatId = z.string().regex(/^(?:[a-f0-9]{48}|g[a-f0-9]{24})$/);
const peerId = z.string().regex(/^[a-f0-9]{24}$/);
const MAX_PINNED = 5;
const MAX_FAVOURITES = 100;
const MAX_ARCHIVED = 500;
const MAX_EMERGENCY = 5;
const updateSchema = z
  .object({
    username: z.string().trim().min(3).max(40).optional(),
    profilePictureUrl: z.string().url().max(2000).nullable().optional(),
    language: z.enum(APP_LANGUAGES).optional(),
    translationLanguage: z.string().refine(isSupportedLanguage, 'Unsupported language').optional(),
    autoTranslate: z.boolean().optional(),
    readReceipts: z.boolean().optional(),
    readAloudVoice: z.enum(['aunty', 'uncle']).optional(),
    promoPushes: z.boolean().optional(),
    handle: z.string().trim().max(21).optional(),
    pinnedChats: z.array(chatId).max(MAX_PINNED).optional(),
    favouriteChats: z.array(chatId).max(MAX_FAVOURITES).optional(),
    archivedChats: z.array(chatId).max(MAX_ARCHIVED).optional(),
    pinnedCallPeers: z.array(peerId).max(MAX_PINNED).optional(),
    favouriteCallPeers: z.array(peerId).max(MAX_FAVOURITES).optional(),
    emergencyContacts: z.array(peerId).max(MAX_EMERGENCY).optional(),
    groupAdds: z.enum(['everyone', 'contacts', 'nobody']).optional(),
    tapDiscoverable: z.boolean().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'Nothing to update');

function requirePhone(input: string): string {
  const phoneNumber = normalizePhone(input);
  if (!phoneNumber) throw badRequest('INVALID_PHONE', 'Enter a valid phone number.');
  return phoneNumber;
}

/** Finds a user, upgrading numbers the previous server stored without a country code. */
async function findUserByPhone(phoneNumber: string): Promise<UserDoc | null> {
  const user = await UserModel.findOne({ phoneNumber: { $in: legacyForms(phoneNumber) } });
  if (user && user.phoneNumber !== phoneNumber) {
    user.phoneNumber = phoneNumber;
    await user.save();
  }
  return user;
}

const sendOtp = (message: string) =>
  asyncHandler(async (req, res) => {
    const phoneNumber = requirePhone(parseBody(req, phoneSchema).phoneNumber);
    const code = await generateAndSendOtp(phoneNumber);
    sendSuccess(res, message, {
      phoneNumber,
      resendInSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
      ...(env.OTP_DEV_EXPOSE ? { devOtp: code } : {}),
    });
  });

router.post('/send-otp', otpLimiter, sendOtp('OTP sent successfully'));
router.post('/resend-otp', otpLimiter, sendOtp('OTP resent successfully'));

router.post(
  '/verify-otp',
  otpLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, verifySchema);
    const phoneNumber = requirePhone(body.phoneNumber);
    await verifyOtp(phoneNumber, body.otp);

    let user = await findUserByPhone(phoneNumber);
    if (!user) {
      user = await UserModel.create({ phoneNumber });
      void linkNewUserToContacts(user);
    }
    const userId = String(user._id);
    const session: AuthSession = {
      accessToken: generateAccessToken(userId),
      refreshToken: await issueRefreshToken(userId),
      user: toUserDto(user),
    };
    sendSuccess(res, 'OTP verified successfully', session);
  }),
);

router.post(
  '/refresh-token',
  authLimiter,
  asyncHandler(async (req, res) => {
    const rotated = await rotateRefreshToken(parseBody(req, refreshSchema).refreshToken);
    const user = await UserModel.findById(rotated.userId);
    if (!user) throw unauthorized('Account no longer exists');
    const session: AuthSession = { accessToken: rotated.accessToken, refreshToken: rotated.refreshToken, user: toUserDto(user) };
    sendSuccess(res, 'Token refreshed', session);
  }),
);

router.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, logoutSchema);
    const userId = await revokeRefreshToken(body.refreshToken);
    // This phone stops getting the account's calls and notifications, even if the app's own removal failed.
    if (userId && body.pushToken) await removePushToken(userId, body.pushToken);
    sendSuccess(res, 'Logged out');
  }),
);

router.get(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const user = await UserModel.findById(userIdOf(req));
    if (!user) throw notFound('USER_NOT_FOUND', 'User not found');
    sendSuccess(res, 'Profile retrieved', { user: toUserDto(user) });
  }),
);

router.delete(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    await deleteAccount(userId);
    sendSuccess(res, 'Account deleted');
    // Sign out every device still connected as this user.
    disconnectUser(userId);
  }),
);

router.put(
  '/update',
  authenticate,
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const body = parseBody(req, updateSchema);
    const user = await UserModel.findById(userId);
    if (!user) throw notFound('USER_NOT_FOUND', 'User not found');

    if (body.username !== undefined) {
      user.username = body.username;
      user.newUser = false;
    }
    let photoChanged = false;
    if (body.profilePictureUrl !== undefined) {
      // Only pictures this user uploaded through /api/uploads may become their avatar.
      if (body.profilePictureUrl !== null && !(await UploadModel.exists({ userId, url: body.profilePictureUrl }))) {
        throw badRequest('UPLOAD_INVALID', 'Upload the picture before setting it as your profile photo.');
      }
      photoChanged = user.profilePictureUrl !== body.profilePictureUrl;
      user.profilePictureUrl = body.profilePictureUrl;
    }
    if (body.language !== undefined) user.language = body.language;
    if (body.translationLanguage !== undefined) user.translationLanguage = body.translationLanguage;
    if (body.autoTranslate !== undefined) user.autoTranslate = body.autoTranslate;
    if (body.readReceipts !== undefined) user.readReceipts = body.readReceipts;
    if (body.readAloudVoice !== undefined) user.readAloudVoice = body.readAloudVoice;
    if (body.promoPushes !== undefined) user.promoPushes = body.promoPushes;
    if (body.pinnedChats !== undefined) user.pinnedChats = [...new Set(body.pinnedChats)];
    if (body.favouriteChats !== undefined) user.favouriteChats = [...new Set(body.favouriteChats)];
    if (body.archivedChats !== undefined) user.archivedChats = [...new Set(body.archivedChats)];
    if (body.pinnedCallPeers !== undefined) user.pinnedCallPeers = [...new Set(body.pinnedCallPeers)];
    if (body.favouriteCallPeers !== undefined) user.favouriteCallPeers = [...new Set(body.favouriteCallPeers)];
    if (body.groupAdds !== undefined) user.groupAdds = body.groupAdds;
    if (body.tapDiscoverable !== undefined) user.tapDiscoverable = body.tapDiscoverable;
    if (body.emergencyContacts !== undefined) {
      const mine = user._id.toString();
      user.emergencyContacts = [...new Set(body.emergencyContacts)].filter((id) => id !== mine);
    }
    if (body.handle !== undefined) {
      const handle = normalizeHandle(body.handle);
      if (!handle) throw badRequest('HANDLE_INVALID', 'Use 3–20 letters, numbers or underscores.');
      if (handle !== user.handle && (await UserModel.exists({ handle, _id: { $ne: user._id } }))) {
        throw badRequest('HANDLE_TAKEN', 'That username is taken.');
      }
      user.handle = handle;
    }
    try {
      await user.save();
    } catch (error) {
      // Two people claiming the same name at the same moment: the unique index decides.
      if ((error as { code?: number }).code === 11000) throw badRequest('HANDLE_TAKEN', 'That username is taken.');
      throw error;
    }

    const dto = toUserDto(user);
    emitToUser(userId, 'userUpdated', dto);
    // Contact cards others shared of me now show my new photo (in the background, never blocking).
    if (photoChanged) void refreshSharedCards(userId, user.profilePictureUrl ?? null).catch(() => undefined);
    sendSuccess(res, 'Profile updated successfully', { user: dto });
  }),
);

const changeKind = z.enum(['phone', 'email']);
const code = z.string().regex(/^\d{6}$/);

/** POST /api/auth/change/start { kind, value } → codes to the current and the new phone/email. */
router.post(
  '/change/start',
  authenticate,
  otpLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ kind: changeKind, value: z.string().trim().min(3).max(254) }));
    sendSuccess(res, 'Codes sent', await startChange(userIdOf(req), body.kind, body.value));
  }),
);

/** POST /api/auth/change/confirm { oldCode?, newCode } → applies the change. */
router.post(
  '/change/confirm',
  authenticate,
  otpLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ oldCode: code.optional(), newCode: code }));
    sendSuccess(res, 'Updated', { user: await confirmChange(userIdOf(req), { old: body.oldCode, new: body.newCode }) });
  }),
);

/** DELETE /api/auth/email → removes my email. */
router.delete(
  '/email',
  authenticate,
  asyncHandler(async (req, res) => sendSuccess(res, 'Email removed', { user: await removeEmail(userIdOf(req)) })),
);

export default router;
