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

// Search tries the phrase as you type; those checks don't count as wrong tries (ordinary searches
// would lock you out), so they are limited per person instead.
const PROBES_PER_MINUTE = 30;
const probes = new Map<string, { windowStart: number; count: number }>();

/** True when this text is my phrase. Never locks; refuses once there have been too many checks this minute. */
export async function probeHiddenPhrase(userId: string, phrase: string): Promise<boolean> {
  const now = Date.now();
  const entry = probes.get(userId);
  if (!entry || now - entry.windowStart > 60_000) probes.set(userId, { windowStart: now, count: 1 });
  else if (++entry.count > PROBES_PER_MINUTE) return false;
  const user = await UserModel.findById(userId).select('+hiddenPhrase hiddenPhraseLockedUntil');
  if (!user?.hiddenPhrase) return false;
  if (user.hiddenPhraseLockedUntil && user.hiddenPhraseLockedUntil.getTime() > now) return false;
  return matches(phrase, user.hiddenPhrase);
}

/**
 * Forgot the phrase: it is removed, and every hidden chat is cleared for me (its messages are gone from
 * my side, the other person keeps theirs) and taken out of Hidden chats, so nothing hidden is exposed.
 */
export async function resetHiddenPhrase(userId: string): Promise<UserDoc> {
  const user = await UserModel.findById(userId);
  if (!user) throw notFound('USER_NOT_FOUND', 'Account not found.');
  const now = new Date();
  for (const messagesArrayID of [...user.hiddenChats.keys()]) {
    user.clearedChats.set(messagesArrayID, now);
    user.pinnedChats = user.pinnedChats.filter((id) => id !== messagesArrayID);
    user.favouriteChats = user.favouriteChats.filter((id) => id !== messagesArrayID);
    user.archivedChats = (user.archivedChats ?? []).filter((id) => id !== messagesArrayID);
    user.hiddenChats.delete(messagesArrayID);
  }
  user.hasHiddenPhrase = false;
  await user.save();
  await UserModel.updateOne({ _id: userId }, { hiddenPhrase: null, hiddenPhraseFailures: 0, hiddenPhraseLockedUntil: null });
  return user;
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
