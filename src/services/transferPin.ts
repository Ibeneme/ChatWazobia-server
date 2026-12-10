import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'crypto';
import { promisify } from 'util';

import { UserModel, toUserDto } from '../models/User';
import { emitToUser } from '../socket/hub';
import { AppError, badRequest } from '../utils/errors';

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

export const PIN_PATTERN = /^\d{4,6}$/;
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;

async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(pin, salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

async function matches(pin: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scrypt(pin, Buffer.from(saltHex, 'hex'), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Checks a PIN, counting wrong tries: after five, sending is locked for 15 minutes.
 * Throws PIN_REQUIRED, PIN_INCORRECT or PIN_LOCKED; returns quietly when the PIN is right or none is set.
 */
export async function verifyTransferPin(userId: string, pin: string | undefined): Promise<void> {
  const user = await UserModel.findById(userId).select('transferPin pinFailures pinLockedUntil');
  if (!user?.transferPin) return;
  if (user.pinLockedUntil && user.pinLockedUntil.getTime() > Date.now()) {
    throw new AppError(423, 'PIN_LOCKED', 'Too many wrong PINs. Try again in 15 minutes.');
  }
  if (!pin) throw new AppError(403, 'PIN_REQUIRED', 'Enter your transfer PIN.');
  if (await matches(pin, user.transferPin)) {
    if (user.pinFailures) await UserModel.updateOne({ _id: userId }, { $set: { pinFailures: 0, pinLockedUntil: null } });
    return;
  }
  const after = await UserModel.findOneAndUpdate({ _id: userId }, { $inc: { pinFailures: 1 } }, { returnDocument: 'after' }).select('pinFailures');
  if ((after?.pinFailures ?? 0) >= MAX_FAILURES) {
    await UserModel.updateOne({ _id: userId }, { $set: { pinFailures: 0, pinLockedUntil: new Date(Date.now() + LOCK_MS) } });
    throw new AppError(423, 'PIN_LOCKED', 'Too many wrong PINs. Try again in 15 minutes.');
  }
  throw new AppError(403, 'PIN_INCORRECT', 'That PIN is not right.');
}

/** Sets or changes the PIN. Changing needs the current one. */
/** Tells every device of mine the new PIN state. */
async function announce(userId: string): Promise<void> {
  const user = await UserModel.findById(userId);
  if (user) emitToUser(userId, 'userUpdated', toUserDto(user));
}

export async function setTransferPin(userId: string, pin: string, currentPin?: string): Promise<void> {
  if (!PIN_PATTERN.test(pin)) throw badRequest('VALIDATION_ERROR', 'Use 4 to 6 digits.');
  await verifyTransferPin(userId, currentPin);
  await UserModel.updateOne({ _id: userId }, { $set: { transferPin: await hashPin(pin), hasTransferPin: true, pinFailures: 0, pinLockedUntil: null } });
  await announce(userId);
}

/** Removes the PIN; needs the current one. */
export async function removeTransferPin(userId: string, currentPin: string): Promise<void> {
  await verifyTransferPin(userId, currentPin);
  await UserModel.updateOne({ _id: userId }, { $set: { transferPin: null, hasTransferPin: false, pinFailures: 0, pinLockedUntil: null } });
  await announce(userId);
}
