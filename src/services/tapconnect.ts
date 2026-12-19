import { randomUUID } from 'crypto';
import { BlockModel } from '../models/Moderation';
import { UserModel } from '../models/User';
import { emitToUser } from '../socket/hub';
import type { TapCard, TapField, TapPerson } from '../types/shared';
import { AppError } from '../utils/errors';

/**
 * TapConnect, an AirDrop-like exchange of contact details. People with TapConnect open on the
 * same network see each other; one sends a request, and nothing is shared until the other accepts.
 */

interface Open {
  socketId: string;
  area: string;
  person: TapPerson;
  fields: TapField[];
}

interface Pending {
  from: string;
  to: string;
  fields: TapField[];
  timer: NodeJS.Timeout;
}

const REQUEST_TTL_MS = 2 * 60_000;
const open = new Map<string, Open>();
const pending = new Map<string, Pending>();

const notFound = () => new AppError(404, 'NOT_FOUND', 'This person is no longer nearby.');

async function blockedBetween(a: string, b: string): Promise<boolean> {
  return (await BlockModel.exists({ $or: [{ userId: a, blockedId: b }, { userId: b, blockedId: a }] })) !== null;
}

/** Everyone else in my area, without people either of us blocked. */
async function nearbyFor(userId: string): Promise<TapPerson[]> {
  const me = open.get(userId);
  if (!me) return [];
  const others = [...open.values()].filter((entry) => entry.area === me.area && entry.person.userId !== userId);
  if (others.length === 0) return [];
  const ids = others.map((entry) => entry.person.userId);
  const blocks = await BlockModel.find({
    $or: [
      { userId, blockedId: { $in: ids } },
      { blockedId: userId, userId: { $in: ids } },
    ],
  }).select('userId blockedId');
  const hidden = new Set(blocks.map((block) => (block.userId === userId ? block.blockedId : block.userId)));
  return others.filter((entry) => !hidden.has(entry.person.userId)).map((entry) => entry.person);
}

async function refreshArea(area: string): Promise<void> {
  const members = [...open.values()].filter((entry) => entry.area === area);
  await Promise.all(members.map(async (entry) => emitToUser(entry.person.userId, 'tap:nearby', await nearbyFor(entry.person.userId))));
}

export async function openTap(userId: string, socketId: string, area: string, fields: TapField[]): Promise<TapPerson[]> {
  const user = await UserModel.findById(userId).select('username handle profilePictureUrl phoneNumber');
  if (!user) throw notFound();
  const previous = open.get(userId);
  open.set(userId, {
    socketId,
    area,
    fields,
    person: { userId, name: user.username ?? '', username: user.handle ?? null, photoUrl: user.profilePictureUrl ?? null, phoneTail: fields.includes('phone') ? user.phoneNumber.slice(-4) : null },
  });
  if (previous && previous.area !== area) await refreshArea(previous.area);
  await refreshArea(area);
  return nearbyFor(userId);
}

export async function closeTap(userId: string): Promise<void> {
  const entry = open.get(userId);
  if (!entry) return;
  open.delete(userId);
  for (const [requestId, request] of pending) {
    if (request.from === userId) cancelRequest(userId, requestId);
  }
  await refreshArea(entry.area);
}

/** The socket that opened TapConnect went away. */
export async function socketGone(userId: string, socketId: string): Promise<void> {
  if (open.get(userId)?.socketId === socketId) await closeTap(userId);
}

export async function requestTap(userId: string, to: string, fields: TapField[]): Promise<{ requestId: string }> {
  const me = open.get(userId);
  const them = open.get(to);
  if (!me || !them || me.area !== them.area || to === userId) throw notFound();
  if (await blockedBetween(userId, to)) throw notFound();
  if (fields.length === 0) throw new AppError(400, 'VALIDATION_ERROR', 'Choose at least one detail to share.');
  const requestId = randomUUID();
  const timer = setTimeout(() => {
    if (!pending.delete(requestId)) return;
    emitToUser(userId, 'tap:result', { requestId, accepted: false, card: null });
    emitToUser(to, 'tap:cancelled', { requestId });
  }, REQUEST_TTL_MS);
  pending.set(requestId, { from: userId, to, fields, timer });
  emitToUser(to, 'tap:incoming', { requestId, from: me.person, fields });
  return { requestId };
}

/** Only the details someone chose, read fresh from their profile. */
async function cardOf(userId: string, fields: TapField[]): Promise<TapCard> {
  const user = await UserModel.findById(userId).select('username handle profilePictureUrl phoneNumber');
  if (!user) throw notFound();
  const card: TapCard = { userId, fields };
  if (fields.includes('name')) card.name = user.username ?? '';
  if (fields.includes('username')) card.username = user.handle ?? null;
  if (fields.includes('photo')) card.photoUrl = user.profilePictureUrl ?? null;
  if (fields.includes('phone')) card.phoneNumber = user.phoneNumber;
  return card;
}

/** The receiver accepts (sharing their own chosen details back) or declines. */
export async function respondTap(userId: string, requestId: string, accept: boolean, fields: TapField[]): Promise<TapCard | null> {
  const request = pending.get(requestId);
  if (!request || request.to !== userId) throw new AppError(404, 'NOT_FOUND', 'This request has ended.');
  pending.delete(requestId);
  clearTimeout(request.timer);
  if (!accept) {
    emitToUser(request.from, 'tap:result', { requestId, accepted: false, card: null });
    return null;
  }
  const [theirs, mine] = await Promise.all([cardOf(request.from, request.fields), cardOf(userId, fields)]);
  emitToUser(request.from, 'tap:result', { requestId, accepted: true, card: mine });
  return theirs;
}

export function cancelRequest(userId: string, requestId: string): void {
  const request = pending.get(requestId);
  if (!request || request.from !== userId) return;
  pending.delete(requestId);
  clearTimeout(request.timer);
  emitToUser(request.to, 'tap:cancelled', { requestId });
}
