import { CallModel, type CallDoc } from '../models/Call';
import { UserModel, type UserDoc } from '../models/User';
import { emitToUser, emitToUsers } from '../socket/hub';
import type { CallCaption, CallEndReason, CallRecord, CaptionToken, CallSession, CallSignal, CallStatus, CallType, IceServer } from '../types/shared';
import { env } from '../config/env';
import { AppError, badRequest, forbidden, notFound } from '../utils/errors';
import { logger } from '../utils/logger';
import { postCallLog, toPeer } from './chat';
import { createCaptionSecret, translateText } from './openai';
import { withCredits } from './credits';
import { pushText, pushToUser } from './push';
import { assertNotBlocked } from './moderation';

const RING_TIMEOUT_MS = env.CALL_RING_SECONDS * 1000;

interface LiveCall {
  callId: string;
  type: CallType;
  callerId: string;
  calleeId: string;
  status: 'ringing' | 'active';
  startedAt: Date;
  answeredAt: Date | null;
  ringTimer: NodeJS.Timeout | null;
  /** Settles once the history record exists, so the end of the call is never written before it. */
  recorded: Promise<unknown>;
  /** Last sign of life from each side's app during the call (heartbeats, signals, media changes). */
  alive: Map<string, number>;
  /** Who is sharing their screen now. One at a time, so two screens never clash. */
  screenSharer: string | null;
  /** The callee may share once the caller has allowed it (for that one share). */
  screenAllowed: Set<string>;
  /** Who asked to turn this voice call into a video call, waiting for the other person's answer. */
  videoAsker: string | null;
}

/** A connected call whose app has sent heartbeats but gone quiet this long has broken. */
const HEARTBEAT_STALE_MS = 35_000;

function touch(call: LiveCall, userId: string): void {
  call.alive.set(userId, Date.now());
}

/** True when an app that sends heartbeats has stopped: the call broke without a hang-up. */
function isStale(call: LiveCall): boolean {
  if (call.status !== 'active') return false;
  const now = Date.now();
  return [...call.alive.values()].some((at) => now - at > HEARTBEAT_STALE_MS);
}

/** Closes connected calls that broke silently, and tells both phones. */
const staleSweep = setInterval(() => {
  for (const call of live.values()) if (isStale(call)) void finish(call, 'ended', 'disconnected');
}, 10_000);
staleSweep.unref();

/** Calls that are ringing or connected. History lives in MongoDB. */
const live = new Map<string, LiveCall>();

/**
 * Socket events are handled concurrently, so a caller's cancel can arrive while the call is still
 * being set up. It is remembered briefly (per caller and call id) and applied once the call exists.
 */
const EARLY_CANCEL_MS = 60_000;
const earlyCancels = new Map<string, number>();
const cancelKey = (userId: string, callId: string) => `${userId}:${callId}`;

function rememberEarlyCancel(userId: string, callId: string): void {
  const now = Date.now();
  for (const [key, at] of earlyCancels) if (now - at > EARLY_CANCEL_MS) earlyCancels.delete(key);
  earlyCancels.set(cancelKey(userId, callId), now);
}

function takeEarlyCancel(userId: string, callId: string): boolean {
  return earlyCancels.delete(cancelKey(userId, callId));
}

const liveCallOf = (userId: string): LiveCall | undefined =>
  [...live.values()].find((call) => call.callerId === userId || call.calleeId === userId);

function requireParticipant(callId: string, userId: string): LiveCall {
  const call = live.get(callId);
  if (!call) throw notFound('CALL_NOT_FOUND', 'This call is no longer available.');
  if (call.callerId !== userId && call.calleeId !== userId) throw forbidden('You are not part of this call.');
  return call;
}

const otherParty = (call: LiveCall, userId: string) => (call.callerId === userId ? call.calleeId : call.callerId);

/** The other person in my answered call, for turning it into a conference. */
export function answeredPartner(userId: string, callId: string): string {
  const call = requireParticipant(callId, userId);
  if (call.status !== 'active') throw badRequest('VALIDATION_ERROR', 'Add people once the call is answered.');
  return otherParty(call, userId);
}

async function sessionFor(call: LiveCall, viewerId: string): Promise<CallSession> {
  const peerId = otherParty(call, viewerId);
  return {
    callId: call.callId,
    type: call.type,
    status: call.status,
    callerId: call.callerId,
    calleeId: call.calleeId,
    peer: toPeer(await UserModel.findById(peerId), peerId),
    startedAt: call.startedAt.toISOString(),
  };
}

async function finish(call: LiveCall, status: CallStatus, reason: CallEndReason): Promise<void> {
  if (!live.delete(call.callId)) return; // Already finished by a concurrent event.
  if (call.ringTimer) clearTimeout(call.ringTimer);
  const endedAt = new Date();
  const durationSeconds = call.answeredAt ? Math.round((endedAt.getTime() - call.answeredAt.getTime()) / 1000) : 0;
  emitToUsers([call.callerId, call.calleeId], 'call:ended', { callId: call.callId, reason, durationSeconds });
  // The caller gave up before an answer: from the callee's side that is a missed call too.
  if (status === 'missed' || status === 'cancelled') void pushMissed(call);
  // Log it in their chat: missed, declined, or how long they talked.
  const outcome = call.answeredAt ? 'completed' : status === 'rejected' ? 'declined' : 'missed';
  void postCallLog(call.callerId, call.calleeId, { callId: call.callId, type: call.type, outcome, durationSeconds });
  try {
    // A call cancelled within moments of starting can end before its record is written.
    await call.recorded.catch(() => undefined);
    await CallModel.updateOne({ callId: call.callId }, { status, endedAt, durationSeconds, answeredAt: call.answeredAt });
  } catch (error) {
    logger.error(`Could not persist the end of call ${call.callId}`, error);
  }
}

export async function initiateCall(callerId: string, payload: { callId: string; calleeId: string; type: CallType }): Promise<CallSession> {
  if (payload.calleeId === callerId) throw badRequest('VALIDATION_ERROR', 'You cannot call yourself.');
  if (live.has(payload.callId)) throw badRequest('VALIDATION_ERROR', 'Call id already in use.');
  const callee = await UserModel.findById(payload.calleeId);
  if (!callee) throw notFound('USER_NOT_FOUND', 'This person is not on Chat WaZoBia.');
  if (callee.deletedAt) throw badRequest('ACCOUNT_DELETED', 'This account was deleted.');
  await assertNotBlocked(callerId, payload.calleeId);
  // Starting a call means this app is not in another one: a leftover call of mine is closed, not "busy".
  const mine = liveCallOf(callerId);
  if (mine) {
    const recent = Date.now() - (mine.alive.get(callerId) ?? 0) < HEARTBEAT_STALE_MS;
    if (mine.status === 'active' && recent) throw new AppError(409, 'CALL_BUSY', 'You are already in a call.');
    await finish(mine, mine.status === 'active' ? 'ended' : 'cancelled', mine.status === 'active' ? 'disconnected' : 'cancelled');
  }

  const startedAt = new Date();
  const theirs = liveCallOf(payload.calleeId);
  if (theirs && isStale(theirs)) await finish(theirs, 'ended', 'disconnected');
  if (liveCallOf(payload.calleeId)) {
    await CallModel.create({ ...payload, callerId, status: 'busy', startedAt, endedAt: startedAt });
    void postCallLog(callerId, payload.calleeId, { callId: payload.callId, type: payload.type, outcome: 'missed', durationSeconds: 0 });
    throw new AppError(409, 'CALL_BUSY', `${callee.username || 'This person'} is on another call.`);
  }

  const call: LiveCall = {
    ...payload,
    callerId,
    status: 'ringing',
    startedAt,
    answeredAt: null,
    ringTimer: null,
    recorded: Promise.resolve(),
    alive: new Map(),
    screenSharer: null,
    screenAllowed: new Set(),
    videoAsker: null,
  };
  call.ringTimer = setTimeout(() => void finish(call, 'missed', 'missed'), RING_TIMEOUT_MS);
  live.set(call.callId, call);
  call.recorded = CallModel.create({ ...payload, callerId, status: 'ringing', startedAt });
  await call.recorded;

  // The caller hung up while the call was being set up.
  if (takeEarlyCancel(callerId, call.callId)) await finish(call, 'cancelled', 'cancelled');
  const incoming = await sessionFor(call, payload.calleeId);
  // The call may have been cancelled while the record was being written.
  if (live.get(call.callId) !== call) throw new AppError(409, 'CALL_UNAVAILABLE', 'The call ended before it could ring.');
  emitToUser(payload.calleeId, 'call:incoming', incoming);
  // Wakes the callee's phone when the app is closed or in the background.
  void pushToUser(payload.calleeId, (language) => ({
    title: incoming.peer.name || incoming.peer.phoneNumber || 'ChatWazobia',
    body: pushText(language, call.type === 'video' ? 'incomingVideo' : 'incomingAudio'),
    data: { kind: 'call', callId: call.callId, sentAt: Date.now(), answerLabel: pushText(language, 'answer'), declineLabel: pushText(language, 'decline'), channelName: pushText(language, 'callsChannel') },
    channelId: 'calls',
    collapseId: `call-${call.callId}`,
    ttl: Math.round(RING_TIMEOUT_MS / 1000),
  }));
  return sessionFor(call, callerId);
}

async function callerName(call: LiveCall): Promise<string> {
  const caller = await UserModel.findById(call.callerId).select('username phoneNumber');
  return caller?.username || caller?.phoneNumber || 'ChatWazobia';
}

/** Replaces the ringing notification (same collapse id) with a missed-call one. */
async function pushMissed(call: LiveCall): Promise<void> {
  const name = await callerName(call);
  await pushToUser(
    call.calleeId,
    (language) => ({
      title: name,
      body: pushText(language, 'missedCall', name),
      data: { kind: 'missedCall', callId: call.callId },
      channelId: 'messages',
      collapseId: `call-${call.callId}`,
    }),
  );
}

/** The callee's device confirms it is showing the incoming call. */
export function acknowledgeRinging(userId: string, callId: string): void {
  const call = live.get(callId);
  if (call && call.calleeId === userId && call.status === 'ringing') emitToUser(call.callerId, 'call:ringing', { callId });
}

export async function acceptCall(userId: string, callId: string): Promise<CallSession> {
  const call = requireParticipant(callId, userId);
  if (call.calleeId !== userId) throw forbidden('Only the person being called can accept.');
  if (call.status !== 'ringing') throw badRequest('VALIDATION_ERROR', 'This call was already answered.');
  if (call.ringTimer) clearTimeout(call.ringTimer);
  call.ringTimer = null;
  call.status = 'active';
  call.answeredAt = new Date();
  touch(call, userId);
  await CallModel.updateOne({ callId }, { status: 'active', answeredAt: call.answeredAt });
  // Every device of both users learns the call was taken, so other devices stop ringing.
  emitToUsers([call.callerId, call.calleeId], 'call:accepted', { callId });
  return sessionFor(call, userId);
}

export async function rejectCall(userId: string, callId: string): Promise<void> {
  const call = live.get(callId);
  if (!call || call.calleeId !== userId || call.status !== 'ringing') return;
  await finish(call, 'rejected', 'rejected');
}

export async function cancelCall(userId: string, callId: string): Promise<void> {
  const call = live.get(callId);
  if (!call) {
    rememberEarlyCancel(userId, callId);
    return;
  }
  if (call.callerId !== userId || call.status !== 'ringing') return;
  await finish(call, 'cancelled', 'cancelled');
}

export async function endCall(userId: string, callId: string): Promise<void> {
  const call = live.get(callId);
  if (!call) {
    rememberEarlyCancel(userId, callId);
    return;
  }
  if (call.callerId !== userId && call.calleeId !== userId) return;
  if (call.status === 'ringing') {
    await finish(call, call.callerId === userId ? 'cancelled' : 'rejected', call.callerId === userId ? 'cancelled' : 'rejected');
  } else {
    await finish(call, 'ended', 'hangup');
  }
}

export function relaySignal(userId: string, callId: string, signal: CallSignal): void {
  const call = requireParticipant(callId, userId);
  touch(call, userId);
  emitToUser(otherParty(call, userId), 'call:signal', { callId, fromUserId: userId, signal });
}

export function relayMediaState(userId: string, callId: string, muted: boolean, cameraOff: boolean): void {
  const call = requireParticipant(callId, userId);
  touch(call, userId);
  emitToUser(otherParty(call, userId), 'call:media', { callId, userId, muted, cameraOff });
}

/** How long a connected call survives one side losing its server connection. Call audio and
 * video flow directly between phones, so a short network change need not end the call. */
const RECONNECT_GRACE_MS = env.CALL_RECONNECT_GRACE_SECONDS * 1000;
const graceTimers = new Map<string, NodeJS.Timeout>();

/** A user lost their last connection. A ringing call they started ends; a connected call waits. */
export async function handleUserOffline(userId: string): Promise<void> {
  const call = liveCallOf(userId);
  if (!call) return;
  if (call.status === 'active') {
    clearTimeout(graceTimers.get(userId));
    graceTimers.set(
      userId,
      setTimeout(() => {
        graceTimers.delete(userId);
        if (live.get(call.callId) === call) void finish(call, 'ended', 'disconnected');
      }, RECONNECT_GRACE_MS),
    );
  } else if (call.callerId === userId) await finish(call, 'cancelled', 'cancelled');
  // A ringing callee may come back online before the ring times out.
}

/** The user is back: keep their connected call going. */
export function handleUserOnline(userId: string): void {
  const timer = graceTimers.get(userId);
  if (timer) clearTimeout(timer);
  graceTimers.delete(userId);
}

/** The app says it is still in this call. */
export function heartbeat(userId: string, callId: string): void {
  const call = live.get(callId);
  if (call && (call.callerId === userId || call.calleeId === userId)) touch(call, userId);
}

/**
 * After reconnecting the app says which call it is really on. A call of mine the app has
 * forgotten (it restarted or the call broke while offline) is closed so nobody stays "busy".
 * A call still ringing for me is kept: the app is told about it again.
 */
export async function syncCalls(userId: string, callId: string | null): Promise<void> {
  const call = liveCallOf(userId);
  if (!call || call.callId === callId) return;
  if (call.status === 'ringing' && call.calleeId === userId) return;
  await finish(call, call.status === 'active' ? 'ended' : 'cancelled', call.status === 'active' ? 'disconnected' : 'cancelled');
}

/** The id of the user's connected call, if any; used when a reconnecting app asks what it missed. */
export function activeCallOf(userId: string): string | null {
  const call = liveCallOf(userId);
  return call && call.status === 'active' ? call.callId : null;
}

/** A reconnecting callee is told about a call that is still ringing for them. */
/** Blocking someone ends any call between the two of us that's ringing or under way. */
export async function endCallsBetween(a: string, b: string): Promise<void> {
  for (const call of [...live.values()]) {
    const between = (call.callerId === a && call.calleeId === b) || (call.callerId === b && call.calleeId === a);
    if (between) await finish(call, call.answeredAt ? 'ended' : 'rejected', 'hangup');
  }
}

export async function resendIncoming(userId: string): Promise<void> {
  const call = liveCallOf(userId);
  if (call && call.calleeId === userId && call.status === 'ringing') {
    emitToUser(userId, 'call:incoming', await sessionFor(call, userId));
  }
}

function toRecord(call: CallDoc, viewerId: string, peers: Map<string, UserDoc>): CallRecord {
  const outgoing = call.callerId === viewerId;
  const peerId = outgoing ? call.calleeId : call.callerId;
  return {
    _id: String(call._id),
    callId: call.callId,
    type: call.type,
    status: call.status,
    callerId: call.callerId,
    calleeId: call.calleeId,
    direction: outgoing ? 'outgoing' : 'incoming',
    peer: toPeer(peers.get(peerId) ?? null, peerId),
    startedAt: call.startedAt.toISOString(),
    answeredAt: call.answeredAt ? call.answeredAt.toISOString() : null,
    endedAt: call.endedAt ? call.endedAt.toISOString() : null,
    durationSeconds: call.durationSeconds,
  };
}

export async function listCalls(userId: string, filter: 'all' | 'missed'): Promise<CallRecord[]> {
  const calls: CallDoc[] =
    filter === 'missed'
      ? await CallModel.find({ calleeId: userId, status: { $in: ['missed', 'busy'] }, hiddenFor: { $ne: userId } }).sort({ startedAt: -1 }).limit(100)
      : await CallModel.find({ $or: [{ callerId: userId }, { calleeId: userId }], hiddenFor: { $ne: userId } }).sort({ startedAt: -1 }).limit(100);
  const peerIds = [...new Set(calls.map((call) => (call.callerId === userId ? call.calleeId : call.callerId)))];
  const users: UserDoc[] = await UserModel.find({ _id: { $in: peerIds } });
  const peers = new Map(users.map((user) => [String(user._id), user] as const));
  return calls.map((call) => toRecord(call, userId, peers));
}

/** Deletes calls from my log only; the other person keeps theirs. */
export async function hideCalls(userId: string, callIds: string[]): Promise<void> {
  await CallModel.updateMany(
    { $or: [{ callerId: userId }, { calleeId: userId }], callId: { $in: callIds } },
    { $addToSet: { hiddenFor: userId } },
  );
}

const STUN: IceServer = { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] };
/** Relay logins from Cloudflare last a day; a new one is fetched well before that runs out. */
const TURN_TTL_SECONDS = 24 * 60 * 60;
let cloudflareTurn: { server: IceServer; expiresAt: number } | null = null;

async function cloudflareTurnServer(): Promise<IceServer | null> {
  if (!env.CLOUDFLARE_TURN_KEY_ID || !env.CLOUDFLARE_TURN_API_TOKEN) return null;
  if (cloudflareTurn && cloudflareTurn.expiresAt > Date.now()) return cloudflareTurn.server;
  try {
    const response = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.CLOUDFLARE_TURN_KEY_ID}/credentials/generate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Cloudflare TURN answered ${response.status}`);
    const body = (await response.json()) as { iceServers?: { urls: string | string[]; username?: string; credential?: string } };
    const found = body.iceServers;
    if (!found?.username || !found.credential) throw new Error('Cloudflare TURN sent no login');
    const urls = Array.isArray(found.urls) ? found.urls : [found.urls];
    const server: IceServer = { urls, username: found.username, credential: found.credential };
    // Refresh at half the lifetime, so a call never starts with a login about to expire.
    cloudflareTurn = { server, expiresAt: Date.now() + (TURN_TTL_SECONDS * 1000) / 2 };
    return server;
  } catch (error) {
    logger.error('Cloudflare TURN credentials failed', error);
    // Keep using the last login while it is still valid.
    return cloudflareTurn?.server ?? null;
  }
}

/** Where phones find each other: STUN always, plus a TURN relay for networks that block direct calls. */
export async function iceServers(): Promise<IceServer[]> {
  const servers: IceServer[] = [STUN];
  const relay = await cloudflareTurnServer();
  if (relay) servers.push(relay);
  if (env.TURN_URLS && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
    servers.push({
      urls: env.TURN_URLS.split(',').map((url) => url.trim()),
      username: env.TURN_USERNAME,
      credential: env.TURN_CREDENTIAL,
    });
  }
  if (servers.length === 1) logger.warn('No TURN relay configured: calls between some networks will not connect.');
  return servers;
}

/** Calls left "ringing"/"active" by a crash can never finish; close them at startup. */
export async function closeStaleCalls(): Promise<void> {
  const now = new Date();
  await CallModel.updateMany({ status: 'ringing' }, { status: 'missed', endedAt: now });
  await CallModel.updateMany({ status: 'active' }, { status: 'ended', endedAt: now });
}

/** Tells the other person that this user wants (or no longer wants) captions of their speech. */
export function relayCaptionsWanted(userId: string, callId: string, on: boolean): void {
  const call = requireParticipant(callId, userId);
  emitToUser(otherParty(call, userId), 'call:captions', { callId, userId, on });
}

/** Listener's translation language, remembered for the length of a call. */
const listenerLanguage = new Map<string, { language: string; at: number }>();

async function languageOf(userId: string): Promise<string> {
  const cached = listenerLanguage.get(userId);
  if (cached && Date.now() - cached.at < 60_000) return cached.language;
  const user = await UserModel.findById(userId).select('translationLanguage');
  const language = user?.translationLanguage || 'en';
  listenerLanguage.set(userId, { language, at: Date.now() });
  return language;
}

/**
 * Passes a caption to the other person. Words in progress go straight through; each finished
 * sentence is translated into the listener's language first.
 */
export async function relayCaption(
  userId: string,
  payload: { callId: string; segmentId: string; text: string; final: boolean },
): Promise<void> {
  const call = requireParticipant(payload.callId, userId);
  if (call.status !== 'active') return;
  const listener = otherParty(call, userId);
  const text = payload.text.trim();
  if (!text) return;
  if (!payload.final) {
    const caption: CallCaption = { callId: call.callId, segmentId: payload.segmentId, text, original: null, final: false };
    emitToUser(listener, 'call:caption', caption);
    return;
  }
  let translated = text;
  try {
    translated = await translateText(text, await languageOf(listener));
  } catch (error) {
    // Better the words as spoken than no caption at all.
    logger.warn(`Caption translation failed for call ${call.callId}`, error);
  }
  const caption: CallCaption = { callId: call.callId, segmentId: payload.segmentId, text: translated, original: text, final: true };
  emitToUser(listener, 'call:caption', caption);
}

/** A short-lived key that lets this user's phone turn its own speech into text during a call. */
export async function captionToken(userId: string, callId: string): Promise<CaptionToken> {
  const call = requireParticipant(callId, userId);
  if (call.status !== 'active') throw badRequest('VALIDATION_ERROR', 'Captions start once the call connects.');
  // Each time captions are switched on: live transcription plus translation into the listener's language.
  return withCredits(userId, 'captions', () => createCaptionSecret());
}

/**
 * I want to share my screen. The caller shares straight away; the person called asks the caller
 * first, who gets an Allow / Decline prompt. Only one screen at a time.
 */
export function requestCallScreen(userId: string, callId: string): { status: 'granted' | 'asked' } {
  const call = requireParticipant(callId, userId);
  if (call.status !== 'active') throw badRequest('CALL_NOT_FOUND', 'The call is not connected yet.');
  if (call.type !== 'video') throw badRequest('VALIDATION_ERROR', 'Screens are shared on video calls only.');
  if (call.screenSharer && call.screenSharer !== userId) throw badRequest('SCREEN_BUSY', 'Someone else is sharing their screen.');
  if (userId === call.callerId || call.screenAllowed.has(userId)) return { status: 'granted' };
  emitToUser(call.callerId, 'call:screenAsk', { callId, userId });
  return { status: 'asked' };
}

/** The caller allows or declines a share request. */
export function answerCallScreen(userId: string, callId: string, requesterId: string, allow: boolean): void {
  const call = requireParticipant(callId, userId);
  if (userId !== call.callerId) throw forbidden('Only the person who started the call can allow screen sharing.');
  if (requesterId !== call.calleeId) return;
  if (allow) call.screenAllowed.add(requesterId);
  emitToUser(requesterId, 'call:screenAnswer', { callId, allow });
}

/** I want this voice call to become a video call: the other person is asked to accept or decline. */
export function requestCallVideo(userId: string, callId: string): void {
  const call = requireParticipant(callId, userId);
  if (call.status !== 'active') throw badRequest('CALL_NOT_FOUND', 'The call is not connected yet.');
  if (call.type === 'video') return;
  call.videoAsker = userId;
  emitToUser(otherParty(call, userId), 'call:videoAsk', { callId, userId });
}

/** The other person accepts or declines the switch to video. */
export function answerCallVideo(userId: string, callId: string, allow: boolean): void {
  const call = requireParticipant(callId, userId);
  const asker = call.videoAsker;
  if (!asker || asker === userId) return;
  call.videoAsker = null;
  if (allow) call.type = 'video';
  emitToUser(asker, 'call:videoAnswer', { callId, allow });
}

/** I started or stopped sharing my screen: the other person shows it full screen. */
export function relayCallScreen(userId: string, callId: string, on: boolean): void {
  const call = requireParticipant(callId, userId);
  if (call.status !== 'active') return;
  if (on) {
    if (userId !== call.callerId && !call.screenAllowed.has(userId)) throw forbidden('The caller has not allowed you to share your screen.');
    if (call.screenSharer && call.screenSharer !== userId) throw badRequest('SCREEN_BUSY', 'Someone else is sharing their screen.');
    call.screenSharer = userId;
  } else {
    if (call.screenSharer === userId) call.screenSharer = null;
    // An approval covers one share; sharing again asks again.
    call.screenAllowed.delete(userId);
  }
  emitToUser(otherParty(call, userId), 'call:screen', { callId, userId, on });
}

/** A reaction during a call (a quick emoji), passed to the other person. */
export function relayCallReaction(userId: string, callId: string, emoji: string): void {
  const call = requireParticipant(callId, userId);
  if (call.status !== 'active') return;
  emitToUser(otherParty(call, userId), 'call:reaction', { callId, userId, emoji });
}
