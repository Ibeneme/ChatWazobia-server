import { randomUUID } from 'crypto';
import { BlockModel } from '../models/Moderation';
import { UserModel } from '../models/User';
import { emitToUser } from '../socket/hub';
import type { TapCard, TapField, TapPerson } from '../types/shared';
import { AppError } from '../utils/errors';

/**
 * TapConnect, an AirDrop-like exchange of contact details. People within 50 m of each other see
 * each other: those with TapConnect open, and anyone else with the app open who lets nearby people
 * find them. Distance comes from the phones' locations, which are kept in memory only and never
 * shown to anyone. Without a location, two people who both have TapConnect open still find each
 * other on the same network. One sends a request, and nothing is shared until the other accepts.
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

export interface Spot {
  lat: number;
  lng: number;
  /** How sure the phone is, in metres. */
  accuracy: number;
}

const REQUEST_TTL_MS = 2 * 60_000;
/** How close counts as nearby. */
export const RANGE_M = 50;
/** A location older than this no longer counts. */
const FRESH_MS = 10 * 60_000;
/** A fix vaguer than this can't tell 50 m apart, so it is ignored. */
const WORST_ACCURACY_M = 100;

const open = new Map<string, Open>();
const pending = new Map<string, Pending>();
/** Every connected app, by socket: who and which network. Findable without opening TapConnect. */
const present = new Map<string, { userId: string; area: string }>();
/** Each person's last location, by user. */
const spots = new Map<string, Spot & { at: number }>();

const notFound = () => new AppError(404, 'NOT_FOUND', 'This person is no longer nearby.');

async function blockedBetween(a: string, b: string): Promise<boolean> {
  return (await BlockModel.exists({ $or: [{ userId: a, blockedId: b }, { userId: b, blockedId: a }] })) !== null;
}

/** Metres between two points on the Earth. */
export function metresBetween(a: Spot, b: Spot): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function spotOf(userId: string): Spot | null {
  const spot = spots.get(userId);
  if (!spot) return null;
  if (Date.now() - spot.at > FRESH_MS) {
    spots.delete(userId);
    return null;
  }
  return spot;
}

/** The phone said where it is. */
export async function setSpot(userId: string, spot: Spot): Promise<void> {
  if (spot.accuracy > WORST_ACCURACY_M) spots.delete(userId);
  else spots.set(userId, { ...spot, at: Date.now() });
  await refreshAll();
}

/**
 * Whether two people are nearby: within 50 m when both locations are known; otherwise, only when
 * both have TapConnect open on the same network.
 */
function near(a: string, aArea: string, b: string, bArea: string, bothOpen: boolean): boolean {
  const here = spotOf(a);
  const there = spotOf(b);
  if (here && there) return metresBetween(here, there) <= RANGE_M;
  return bothOpen && aArea === bArea;
}

/** People with the app open but TapConnect closed, nearby and findable. Name, photo and username only. */
async function passiveNear(userId: string, area: string, except: Set<string>): Promise<TapPerson[]> {
  const ids = [
    ...new Set(
      [...present.values()].filter((entry) => !except.has(entry.userId) && near(userId, area, entry.userId, entry.area, false)).map((entry) => entry.userId),
    ),
  ];
  if (ids.length === 0) return [];
  const users = await UserModel.find({ _id: { $in: ids }, tapDiscoverable: { $ne: false } }).select('username handle profilePictureUrl');
  return users.map((user) => ({ userId: String(user._id), name: user.username ?? '', username: user.handle ?? null, photoUrl: user.profilePictureUrl ?? null, phoneTail: null }));
}

/** Everyone else nearby, without people either of us blocked. */
async function nearbyFor(userId: string): Promise<TapPerson[]> {
  const me = open.get(userId);
  if (!me) return [];
  const opened = [...open.values()]
    .filter((entry) => entry.person.userId !== userId && near(userId, me.area, entry.person.userId, entry.area, true))
    .map((entry) => entry.person);
  const passive = await passiveNear(userId, me.area, new Set([userId, ...opened.map((person) => person.userId)]));
  const others = [...opened, ...passive];
  if (others.length === 0) return [];
  const ids = others.map((person) => person.userId);
  const blocks = await BlockModel.find({
    $or: [
      { userId, blockedId: { $in: ids } },
      { blockedId: userId, userId: { $in: ids } },
    ],
  }).select('userId blockedId');
  const hidden = new Set(blocks.map((block) => (block.userId === userId ? block.blockedId : block.userId)));
  return others.filter((person) => !hidden.has(person.userId));
}

/** Everyone with TapConnect open gets a fresh nearby list. */
async function refreshAll(): Promise<void> {
  if (open.size === 0) return;
  await Promise.all([...open.values()].map(async (entry) => emitToUser(entry.person.userId, 'tap:nearby', await nearbyFor(entry.person.userId))));
}

export async function openTap(userId: string, socketId: string, area: string, fields: TapField[], spot?: Spot): Promise<TapPerson[]> {
  if (spot) {
    if (spot.accuracy > WORST_ACCURACY_M) spots.delete(userId);
    else spots.set(userId, { ...spot, at: Date.now() });
  }
  const user = await UserModel.findById(userId).select('username handle profilePictureUrl phoneNumber');
  if (!user) throw notFound();
  open.set(userId, {
    socketId,
    area,
    fields,
    person: { userId, name: user.username ?? '', username: user.handle ?? null, photoUrl: user.profilePictureUrl ?? null, phoneTail: fields.includes('phone') ? user.phoneNumber.slice(-4) : null },
  });
  await refreshAll();
  return nearbyFor(userId);
}

export async function closeTap(userId: string): Promise<void> {
  const entry = open.get(userId);
  if (!entry) return;
  open.delete(userId);
  for (const [requestId, request] of pending) {
    if (request.from === userId) cancelRequest(userId, requestId);
  }
  await refreshAll();
}

/** An app connected: people with TapConnect open on its network now see this person too. */
export async function socketCame(userId: string, socketId: string, area: string): Promise<void> {
  present.set(socketId, { userId, area });
  await refreshAll();
}

/** A socket went away: it leaves the nearby lists, and closes TapConnect if it had it open. */
export async function socketGone(userId: string, socketId: string): Promise<void> {
  const was = present.get(socketId);
  present.delete(socketId);
  // Their last app closed: forget where they were.
  if (![...present.values()].some((entry) => entry.userId === userId)) spots.delete(userId);
  if (open.get(userId)?.socketId === socketId) await closeTap(userId);
  else if (was) await refreshAll();
}

/** Someone nearby I may send a request to: with TapConnect open, or findable with the app open. */
async function reachable(userId: string, to: string, area: string): Promise<boolean> {
  const opened = open.get(to);
  if (opened) return near(userId, area, to, opened.area, true);
  if (![...present.values()].some((entry) => entry.userId === to && near(userId, area, to, entry.area, false))) return false;
  return (await UserModel.exists({ _id: to, tapDiscoverable: { $ne: false } })) !== null;
}

export async function requestTap(userId: string, to: string, fields: TapField[]): Promise<{ requestId: string }> {
  const me = open.get(userId);
  if (!me || to === userId || !(await reachable(userId, to, me.area))) throw notFound();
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
