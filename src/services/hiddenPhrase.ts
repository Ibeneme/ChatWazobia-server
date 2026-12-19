import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'crypto';
import { promisify } from 'util';

import { UserModel, type UserDoc } from '../models/User';
import { AppError, badRequest, notFound } from '../utils/errors';

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;

/** Case and spacing don't matter: "Blue Moon" and "blue  moon" are the same phrase. */
const normalise = (phrase: string) => phrase.trim().replace(/\s+/g, ' ').toLowerCase();

async function hash(phrase: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(normalise(phrase), salt, 32)).toString('hex')}`;
}

async function matches(phrase: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scrypt(normalise(phrase), Buffer.from(saltHex, 'hex'), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Checks the phrase that opens hidden chats; five wrong tries lock it for 15 minutes. Quiet when none is set. */
export async function checkHiddenPhrase(userId: string, phrase: string | undefined): Promise<void> {
  const user = await UserModel.findById(userId).select('+hiddenPhrase hiddenPhraseFailures hiddenPhraseLockedUntil');
  if (!user) throw notFound('USER_NOT_FOUND', 'Account not found.');
  if (!user.hiddenPhrase) return;
  if (user.hiddenPhraseLockedUntil && user.hiddenPhraseLockedUntil.getTime() > Date.now()) {
    throw new AppError(429, 'PHRASE_LOCKED', 'Too many wrong tries. Try again in a few minutes.');
  }
  if (!phrase) throw new AppError(401, 'PHRASE_REQUIRED', 'Enter your secret phrase.');
  if (await matches(phrase, user.hiddenPhrase)) {
    if (user.hiddenPhraseFailures) await UserModel.updateOne({ _id: userId }, { hiddenPhraseFailures: 0, hiddenPhraseLockedUntil: null });
    return;
  }
  const failures = (user.hiddenPhraseFailures ?? 0) + 1;
  const locked = failures >= MAX_FAILURES;
  await UserModel.updateOne({ _id: userId }, { hiddenPhraseFailures: locked ? 0 : failures, hiddenPhraseLockedUntil: locked ? new Date(Date.now() + LOCK_MS) : null });
  throw new AppError(401, locked ? 'PHRASE_LOCKED' : 'PHRASE_INCORRECT', 'That phrase is not right.');
}

/** Sets, changes or removes (null) the secret phrase; changing or removing one needs the current phrase. */
export async function setHiddenPhrase(userId: string, phrase: string | null, current?: string): Promise<UserDoc> {
  await checkHiddenPhrase(userId, current);
  if (phrase !== null && normalise(phrase).length < 4) throw badRequest('VALIDATION_ERROR', 'Use at least 4 characters.');
  const user = await UserModel.findById(userId);
  if (!user) throw notFound('USER_NOT_FOUND', 'Account not found.');
  await UserModel.updateOne({ _id: userId }, { hiddenPhrase: phrase === null ? null : await hash(phrase), hasHiddenPhrase: phrase !== null, hiddenPhraseFailures: 0, hiddenPhraseLockedUntil: null });
  user.hasHiddenPhrase = phrase !== null;
  return user;
}
