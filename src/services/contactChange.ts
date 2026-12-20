import crypto from 'crypto';

import { env } from '../config/env';
import { ContactChangeModel } from '../models/ContactChange';
import { UserModel, toUserDto } from '../models/User';
import { emitToUser } from '../socket/hub';
import type { User } from '../types/shared';
import { AppError, badRequest, notFound, tooMany } from '../utils/errors';
import { normalizePhone } from '../utils/phone';
import { sendEmailCode } from './email';
import { sendSms } from './sms';

const TTL_MS = 10 * 60_000;
const COOLDOWN_MS = 30_000;
const MAX_ATTEMPTS = 5;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** Common throwaway-email services. */
const DISPOSABLE = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'sharklasers.com', '10minutemail.com', 'temp-mail.org', 'tempmail.com',
  'yopmail.com', 'trashmail.com', 'getnada.com', 'dispostable.com', 'maildrop.cc', 'mohmal.com', 'emailondeck.com', 'fakeinbox.com',
  'throwawaymail.com', 'mintemail.com', 'tempail.com', 'mailnesia.com', 'mytemp.email', 'tempr.email', 'discard.email', 'burnermail.io',
  '1secmail.com', 'moakt.com', 'spamgourmet.com', 'tempmailo.com', 'emailfake.com', 'inboxkitten.com', 'mail.tm',
]);

const hash = (userId: string, slot: 'old' | 'new', code: string) => crypto.createHmac('sha256', env.OTP_SECRET).update(`change:${userId}:${slot}:${code}`).digest('hex');
const newCode = () => crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function deliver(kind: 'phone' | 'email', to: string, code: string, slot: 'old' | 'new', firstEmail = false): Promise<void> {
  if (kind === 'email') return sendEmailCode(to, code, slot === 'old' ? 'current' : firstEmail ? 'signup' : 'new');
  const body =
    slot === 'old'
      ? `Chat WaZoBia: someone is changing the phone number on your account. Code: ${code}. Don't share it. If this wasn't you, ignore this.`
      : `Chat WaZoBia: your code to confirm this number is ${code}. It expires in 10 minutes.`;
  await sendSms(to, body);
}

/**
 * Starts changing my phone number or email: a code goes to the current one (when there is one)
 * and another to the new one. Both are needed to finish. Codes come back only in dev mode.
 */
export async function startChange(userId: string, kind: 'phone' | 'email', raw: string): Promise<{ to: { old: string | null; new: string }; devCodes?: { old: string | null; new: string } }> {
  const user = await UserModel.findById(userId);
  if (!user) throw notFound('USER_NOT_FOUND', 'Account not found.');

  let value: string;
  let current: string | null;
  if (kind === 'phone') {
    const phone = normalizePhone(raw);
    if (!phone) throw badRequest('INVALID_PHONE', 'Enter a valid phone number.');
    value = phone;
    current = user.phoneNumber;
    if (value === current) throw badRequest('SAME_VALUE', 'That is already your number.');
    if (await UserModel.exists({ phoneNumber: value })) throw badRequest('PHONE_TAKEN', 'Another account uses that number.');
  } else {
    value = raw.trim().toLowerCase();
    if (!EMAIL.test(value) || value.length > 254) throw badRequest('VALIDATION_ERROR', 'Enter a valid email address.');
    // Throwaway inboxes make it easy to open many fake accounts.
    if (DISPOSABLE.has(value.split('@')[1] ?? '')) throw badRequest('EMAIL_DISPOSABLE', 'Use your own email, not a temporary one.');
    current = user.email ?? null;
    if (value === current) throw badRequest('SAME_VALUE', 'That is already your email.');
    if (await UserModel.exists({ email: value })) throw badRequest('EMAIL_TAKEN', 'Another account uses that email.');
  }

  const mask = (text: string) => (kind === 'email' ? text.replace(/^(.).*(@.*)$/, '$1•••$2') : `•••${text.slice(-4)}`);
  const to = { old: current ? mask(current) : null, new: mask(value) };

  const pending = await ContactChangeModel.findOne({ userId });
  const sameTarget = Boolean(pending && pending.kind === kind && pending.newValue === value && pending.expiresAt.getTime() > Date.now());
  // Asked again for the same address within a few seconds (a double tap, or two quick tries):
  // the codes already sent stay the ones to use, so no second email makes the first one wrong.
  if (sameTarget && !env.OTP_NO_LIMITS && Date.now() - pending!.sentAt.getTime() < COOLDOWN_MS) return { to };

  const oldCode = current ? newCode() : null;
  const freshCode = newCode();
  const sentAt = new Date();
  try {
    await ContactChangeModel.findOneAndUpdate(
      // Claimed in one step: of two requests racing for the same address, only one sends codes.
      env.OTP_NO_LIMITS ? { userId } : { userId, $nor: [{ kind, newValue: value, sentAt: { $gt: new Date(Date.now() - COOLDOWN_MS) } }] },
      {
        userId,
        kind,
        newValue: value,
        oldCode: oldCode ? hash(userId, 'old', oldCode) : null,
        newCode: hash(userId, 'new', freshCode),
        // A resend to the same address: the code in the earlier email still works.
        previousNewCode: sameTarget ? pending!.newCode : null,
        attempts: 0,
        expiresAt: new Date(Date.now() + TTL_MS),
        sentAt,
      },
      { upsert: true },
    );
  } catch (error) {
    // The other request won the race (unique userId): its codes are on their way.
    if ((error as { code?: number }).code === 11000) return { to };
    throw error;
  }
  try {
    if (current && oldCode) await deliver(kind, current, oldCode, 'old');
    await deliver(kind, value, freshCode, 'new', !current);
  } catch (error) {
    // Nothing usable was sent: forget these codes so the next try starts clean.
    await ContactChangeModel.deleteOne({ userId, sentAt });
    throw error;
  }

  return {
    to,
    ...(env.OTP_DEV_EXPOSE ? { devCodes: { old: oldCode, new: freshCode } } : {}),
  };
}

/** Finishes the change with both codes; tells my other devices. */
export async function confirmChange(userId: string, codes: { old?: string; new: string }): Promise<User> {
  const pending = await ContactChangeModel.findOne({ userId });
  if (!pending || pending.expiresAt.getTime() < Date.now()) throw badRequest('NO_CHANGE_PENDING', 'Those codes expired. Start again.');
  if (pending.attempts >= MAX_ATTEMPTS && !env.OTP_NO_LIMITS) {
    await pending.deleteOne();
    throw tooMany('OTP_TOO_MANY_ATTEMPTS', 'Too many wrong codes. Start again.');
  }
  const oldOk = pending.oldCode === null || (codes.old !== undefined && same(pending.oldCode, hash(userId, 'old', codes.old)));
  const typed = hash(userId, 'new', codes.new);
  const newOk = same(pending.newCode, typed) || (pending.previousNewCode !== null && same(pending.previousNewCode, typed));
  if (!oldOk || !newOk) {
    await ContactChangeModel.updateOne({ userId }, { $inc: { attempts: 1 } });
    throw badRequest('OTP_INVALID', 'A code you entered is incorrect.');
  }

  const field = pending.kind === 'phone' ? 'phoneNumber' : 'email';
  try {
    await UserModel.updateOne({ _id: userId }, { $set: { [field]: pending.newValue } });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      throw badRequest(pending.kind === 'phone' ? 'PHONE_TAKEN' : 'EMAIL_TAKEN', 'Another account took that in the meantime.');
    }
    throw error;
  }
  await pending.deleteOne();
  const user = await UserModel.findById(userId);
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'Account not found.');
  const dto = toUserDto(user);
  emitToUser(userId, 'userUpdated', dto);
  return dto;
}

/** Removes my email (no codes needed: it only takes a way to reach me away). */
export async function removeEmail(userId: string): Promise<User> {
  await UserModel.updateOne({ _id: userId }, { $unset: { email: 1 } });
  const user = await UserModel.findById(userId);
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'Account not found.');
  const dto = toUserDto(user);
  emitToUser(userId, 'userUpdated', dto);
  return dto;
}
