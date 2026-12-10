import { Router } from 'express';

import { authenticate, userIdOf } from '../middleware/auth';
import { z } from 'zod';

import { parseBody } from '../middleware/validate';
import { UserModel } from '../models/User';
import { getCredits, isCoinAmount, listTransfers, transferCredits, transferCreditsToMany } from '../services/credits';
import { GroupModel } from '../models/Group';
import { postGroupTransferCard, postTransferCard } from '../services/chat';
import { removeTransferPin, setTransferPin, verifyTransferPin } from '../services/transferPin';
import { badRequest, notFound } from '../utils/errors';
import { normalizeHandle } from '../utils/handle';
import { normalizePhone } from '../utils/phone';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();
router.use(authenticate);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    sendSuccess(res, 'Credits', { credits: await getCredits(userIdOf(req)) });
  }),
);

/** Finds someone by user id, @username or phone number. */
async function resolveRecipient(to: string): Promise<string> {
  const value = to.trim();
  if (/^[a-f0-9]{24}$/i.test(value)) return value;
  const phone = /^[+\d][\d\s()-]{5,}$/.test(value) ? normalizePhone(value) : null;
  const handle = phone ? null : normalizeHandle(value);
  const user = phone ? await UserModel.findOne({ phoneNumber: phone }).select('_id') : handle ? await UserModel.findOne({ handle }).select('_id') : null;
  if (!user) throw notFound('USER_NOT_FOUND', 'We couldn’t find anyone with that username or number.');
  return String(user._id);
}

const transferSchema = z.object({
  to: z.string().trim().min(1).max(40),
  amount: z.number().refine(isCoinAmount, 'Send at least 0.01 CWC, with up to two decimal places.').refine((value) => value <= 1_000_000),
  /** Post a card in our chat; the id makes retries safe. */
  messageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  /** Needed when a transfer PIN is set. */
  pin: z.string().regex(/^\d{4,6}$/).optional(),
});

/** POST /api/credits/transfer → sends CWC atomically, optionally with a chat card. */
router.post(
  '/transfer',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const body = parseBody(req, transferSchema);
    const toUserId = await resolveRecipient(body.to);
    if (toUserId === userId) throw badRequest('CANNOT_SEND_SELF', 'You can’t send coins to yourself.');
    await verifyTransferPin(userId, body.pin);
    const result = await transferCredits(userId, toUserId, body.amount);
    const message = body.messageId ? await postTransferCard(userId, result.transfer.transferId, body.messageId) : null;
    sendSuccess(res, 'Coins sent', { ...result, message });
  }),
);

const groupTransferSchema = z.object({
  groupId: z.string().regex(/^[a-f0-9]{24}$/),
  /** Member ids; each gets `amount`. */
  to: z.array(z.string().regex(/^[a-f0-9]{24}$/)).min(1).max(512),
  amount: z.number().refine(isCoinAmount, 'Send at least 0.01 CWC, with up to two decimal places.').refine((value) => value <= 1_000_000),
  messageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  pin: z.string().regex(/^\d{4,6}$/).optional(),
});

/** POST /api/credits/transfer-group → the same amount to each chosen member of a group I'm in; one card in the group. */
router.post(
  '/transfer-group',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const body = parseBody(req, groupTransferSchema);
    const group = await GroupModel.findById(body.groupId).select('members.userId');
    const members = new Set(group?.members.map((member) => member.userId) ?? []);
    if (!group || !members.has(userId)) throw notFound('CONVERSATION_NOT_FOUND', 'Group not found.');
    const to = [...new Set(body.to)];
    if (to.includes(userId)) throw badRequest('CANNOT_SEND_SELF', 'You can’t send coins to yourself.');
    if (to.some((id) => !members.has(id))) throw badRequest('USER_NOT_FOUND', 'Everyone you send to must be in the group.');
    await verifyTransferPin(userId, body.pin);
    const result = await transferCreditsToMany(userId, to, body.amount);
    const message = await postGroupTransferCard(userId, body.groupId, result.transfers.map((transfer) => transfer.transferId), body.messageId);
    sendSuccess(res, 'Coins sent', { ...result, message });
  }),
);

const pinSchema = z.object({ pin: z.string().regex(/^\d{4,6}$/), currentPin: z.string().regex(/^\d{4,6}$/).optional() });

/** POST /api/credits/pin → set or change the transfer PIN (changing needs the current one). */
router.post(
  '/pin',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, pinSchema);
    await setTransferPin(userIdOf(req), body.pin, body.currentPin);
    sendSuccess(res, 'PIN saved');
  }),
);

/** DELETE /api/credits/pin → remove it (needs the current one). */
router.delete(
  '/pin',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ pin: z.string().regex(/^\d{4,6}$/) }));
    await removeTransferPin(userIdOf(req), body.pin);
    sendSuccess(res, 'PIN removed');
  }),
);

router.get(
  '/transfers',
  asyncHandler(async (req, res) => {
    sendSuccess(res, 'Transfers', { transfers: await listTransfers(userIdOf(req)) });
  }),
);

export default router;
