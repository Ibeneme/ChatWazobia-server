import { GroupModel, groupChatId } from '../models/Group';
import { UserModel } from '../models/User';
import { emitToUser, emitToUsers } from '../socket/hub';
import { GROUP_CALL_MAX, type CallSignal, type CallType, type GroupCallSession } from '../types/shared';
import { env } from '../config/env';
import { AppError, badRequest, forbidden, notFound } from '../utils/errors';
import { logger } from '../utils/logger';
import { answeredPartner } from './calls';
import { toPeer } from './chat';
import { isBlockedBetween } from './moderation';
import { pushText, pushToUser } from './push';

const RING_TIMEOUT_MS = env.CALL_RING_SECONDS * 1000;
/** A dropped participant gets this long to come back before they are taken out of the call. */
const RECONNECT_GRACE_MS = 20_000;

interface GroupCall {
  callId: string;
  /** Null for a conference: a call between people that belongs to no group. */
  groupId: string | null;
  groupName: string;
  type: CallType;
  hostId: string;
  joined: Set<string>;
  ringing: Set<string>;
  /** Who may join a conference: everyone invited so far. Groups use their member list instead. */
  allowed: Set<string>;
  startedAt: Date;
  ringTimer: NodeJS.Timeout | null;
  /** Who is sharing their screen now. One at a time, so two screens never clash. */
  screenSharer: string | null;
  /** People the host has allowed to share (for one share each). */
  screenAllowed: Set<string>;
}

/** Live group calls by call id. One call per group at a time. */
const live = new Map<string, GroupCall>();
const graceTimers = new Map<string, NodeJS.Timeout>();

const callOfGroup = (groupId: string) => [...live.values()].find((call) => call.groupId === groupId);
/** People still being rung after a later invite; the first ring has its own timer. */
const inviteTimers = new Map<string, NodeJS.Timeout>();
const callsOfUser = (userId: string) => [...live.values()].filter((call) => call.joined.has(userId));

async function memberIdsOf(groupId: string): Promise<string[]> {
  const group = await GroupModel.findById(groupId).select('members.userId').lean();
  return group ? group.members.map((member) => String(member.userId)) : [];
}

/** Who may be in this call: the group's members, or a conference's invitees. */
async function allowedIn(call: GroupCall): Promise<string[]> {
  return call.groupId ? memberIdsOf(call.groupId) : [...call.allowed];
}

async function sessionOf(call: GroupCall): Promise<GroupCallSession> {
  const ids = [...call.joined];
  const users = await UserModel.find({ _id: { $in: ids } });
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return {
    callId: call.callId,
    messagesArrayID: call.groupId ? groupChatId(call.groupId) : '',
    groupName: call.groupName,
    type: call.type,
    hostId: call.hostId,
    participants: ids.map((id) => toPeer(byId.get(id) ?? null, id)),
    ringingIds: [...call.ringing],
    startedAt: call.startedAt.toISOString(),
  };
}

/** Tells every member of the group who is in its call, so the chat can offer "Join". */
async function broadcastState(call: GroupCall | null, groupId: string | null): Promise<void> {
  // A conference has no group chat to show "Join" in.
  if (!groupId) return;
  const members = await memberIdsOf(groupId);
  const session = call && live.get(call.callId) === call ? await sessionOf(call) : null;
  emitToUsers(members, 'gcall:state', { messagesArrayID: groupChatId(groupId), session });
}

function stopRinging(call: GroupCall, userIds: readonly string[]): void {
  if (userIds.length === 0) return;
  for (const id of userIds) call.ringing.delete(id);
  emitToUsers(userIds, 'gcall:stopRinging', { callId: call.callId });
}

function end(call: GroupCall): void {
  if (!live.delete(call.callId)) return;
  if (call.ringTimer) clearTimeout(call.ringTimer);
  clearTimeout(inviteTimers.get(call.callId));
  inviteTimers.delete(call.callId);
  stopRinging(call, [...call.ringing]);
  void broadcastState(null, call.groupId).catch((error: unknown) => logger.error('Group call state failed', error));
}

/** Starts a call in a group or team and rings the chosen members. Joins the running call if there is one. */
export async function startGroupCall(
  userId: string,
  payload: { callId: string; groupId: string; type: CallType; memberIds: string[] },
): Promise<GroupCallSession> {
  const groupId = payload.groupId.startsWith('g') ? payload.groupId.slice(1) : payload.groupId;
  const group = await GroupModel.findById(groupId);
  if (!group) throw notFound('CONVERSATION_NOT_FOUND', 'This group no longer exists.');
  const members = new Set(group.members.map((member) => String(member.userId)));
  if (!members.has(userId)) throw forbidden('You are not in this group.');

  const running = callOfGroup(groupId);
  if (running) return joinGroupCall(userId, running.callId);
  if (callsOfUser(userId).length > 0) throw new AppError(409, 'CALL_BUSY', 'You are already in a call.');

  const invited = [...new Set(payload.memberIds)].filter((id) => id !== userId && members.has(id));
  if (invited.length === 0) throw badRequest('VALIDATION_ERROR', 'Pick at least one member to call.');
  if (invited.length + 1 > GROUP_CALL_MAX) throw badRequest('CALL_FULL', `A group call can have up to ${GROUP_CALL_MAX} people.`);

  const call: GroupCall = {
    callId: payload.callId,
    groupId,
    groupName: group.name,
    type: payload.type,
    hostId: userId,
    joined: new Set([userId]),
    ringing: new Set(invited),
    allowed: new Set(),
    startedAt: new Date(),
    ringTimer: null,
    screenSharer: null,
    screenAllowed: new Set(),
  };
  live.set(call.callId, call);
  call.ringTimer = setTimeout(() => {
    call.ringTimer = null;
    stopRinging(call, [...call.ringing]);
    // Nobody picked up: the caller is alone, so the call is over.
    if (call.joined.size <= 1) end(call);
    else void broadcastState(call, groupId);
  }, RING_TIMEOUT_MS);

  const session = await sessionOf(call);
  ring(call, session, invited);
  await broadcastState(call, groupId);
  return session;
}

/** Rings people for a call: on their open apps, and by push for phones that are asleep. */
function ring(call: GroupCall, session: GroupCallSession, ids: string[]): void {
  if (ids.length === 0) return;
  emitToUsers(ids, 'gcall:incoming', session);
  const caller = session.participants.find((peer) => peer._id === call.hostId)?.name ?? session.participants[0]?.name ?? '';
  for (const id of ids) {
    void pushToUser(id, (language) => ({
      title: call.groupName ? `${call.groupName} · ${caller}` : caller,
      body: pushText(language, call.type === 'video' ? 'incomingVideo' : 'incomingAudio'),
      data: { kind: 'groupCall', callId: call.callId, groupId: call.groupId ? groupChatId(call.groupId) : '' },
      channelId: 'calls',
      collapseId: `gcall-${call.callId}`,
      ttl: Math.round(RING_TIMEOUT_MS / 1000),
    }));
  }
}

/** Keeps only people who exist, aren't in the call yet and haven't blocked (or been blocked by) the inviter. */
async function invitable(userId: string, call: GroupCall | null, ids: readonly string[]): Promise<string[]> {
  const wanted = [...new Set(ids)].filter((id) => id !== userId && !call?.joined.has(id) && !call?.ringing.has(id));
  const found = await UserModel.find({ _id: { $in: wanted }, deletedAt: null }).select('_id').lean();
  const existing = new Set(found.map((user) => String(user._id)));
  const allowed: string[] = [];
  for (const id of wanted) if (existing.has(id) && !(await isBlockedBetween(userId, id))) allowed.push(id);
  return allowed;
}

/**
 * Turns my answered one-to-one call into a conference: the other person is moved across
 * and the people I picked are rung. Both phones then leave the one-to-one call.
 */
export async function startConference(
  userId: string,
  payload: { callId: string; fromCallId: string; type: CallType; memberIds: string[] },
): Promise<GroupCallSession> {
  const partner = answeredPartner(userId, payload.fromCallId);
  if (callsOfUser(userId).length > 0) throw new AppError(409, 'CALL_BUSY', 'You are already in a call.');
  const invited = (await invitable(userId, null, payload.memberIds)).filter((id) => id !== partner);
  if (invited.length === 0) throw badRequest('VALIDATION_ERROR', 'Pick at least one person to add.');
  if (invited.length + 2 > GROUP_CALL_MAX) throw badRequest('CALL_FULL', `A group call can have up to ${GROUP_CALL_MAX} people.`);

  const call: GroupCall = {
    callId: payload.callId,
    groupId: null,
    groupName: '',
    type: payload.type,
    hostId: userId,
    joined: new Set([userId]),
    ringing: new Set(invited),
    allowed: new Set([userId, partner, ...invited]),
    startedAt: new Date(),
    ringTimer: null,
    screenSharer: null,
    screenAllowed: new Set(),
  };
  live.set(call.callId, call);
  call.ringTimer = setTimeout(() => {
    call.ringTimer = null;
    stopRinging(call, [...call.ringing]);
    if (call.joined.size <= 1) end(call);
  }, RING_TIMEOUT_MS);

  const session = await sessionOf(call);
  // The person already on the line comes across without ringing.
  emitToUser(partner, 'gcall:upgrade', { fromCallId: payload.fromCallId, session });
  ring(call, session, invited);
  return session;
}

/** Rings more people into a call I'm in. In a group call they must be members of the group. */
export async function inviteToGroupCall(userId: string, payload: { callId: string; memberIds: string[] }): Promise<GroupCallSession> {
  const call = requireJoined(userId, payload.callId);
  let invited = await invitable(userId, call, payload.memberIds);
  if (call.groupId) {
    const members = new Set(await memberIdsOf(call.groupId));
    invited = invited.filter((id) => members.has(id));
  }
  if (invited.length === 0) throw badRequest('VALIDATION_ERROR', 'Pick at least one person to add.');
  if (call.joined.size + call.ringing.size + invited.length > GROUP_CALL_MAX) {
    throw badRequest('CALL_FULL', `A group call can have up to ${GROUP_CALL_MAX} people.`);
  }
  for (const id of invited) {
    call.ringing.add(id);
    call.allowed.add(id);
  }
  // Each invite rings for the full time; the latest one decides when ringing stops.
  clearTimeout(inviteTimers.get(call.callId));
  inviteTimers.set(
    call.callId,
    setTimeout(() => {
      inviteTimers.delete(call.callId);
      if (live.get(call.callId) !== call) return;
      stopRinging(call, [...call.ringing]);
      if (call.joined.size <= 1) end(call);
      else void broadcastState(call, call.groupId);
    }, RING_TIMEOUT_MS),
  );
  const session = await sessionOf(call);
  ring(call, session, invited);
  await broadcastState(call, call.groupId);
  return session;
}

/** Joins a running call. Any member of the group may join, rung or not. */
export async function joinGroupCall(userId: string, callId: string): Promise<GroupCallSession> {
  const call = live.get(callId);
  if (!call) throw notFound('CALL_NOT_FOUND', 'This call has ended.');
  if (!(await allowedIn(call)).includes(userId)) throw forbidden('You are not in this call.');
  clearTimeout(graceTimers.get(userId));
  graceTimers.delete(userId);
  if (!call.joined.has(userId)) {
    if (callsOfUser(userId).length > 0) throw new AppError(409, 'CALL_BUSY', 'You are already in a call.');
    if (call.joined.size >= GROUP_CALL_MAX) throw badRequest('CALL_FULL', `A group call can have up to ${GROUP_CALL_MAX} people.`);
    const others = [...call.joined];
    call.joined.add(userId);
    const me = toPeer(await UserModel.findById(userId), userId);
    emitToUsers(others, 'gcall:joined', { callId, peer: me });
  }
  // Their other phones stop ringing too.
  stopRinging(call, [userId]);
  await broadcastState(call, call.groupId);
  return sessionOf(call);
}

export function declineGroupCall(userId: string, callId: string): void {
  const call = live.get(callId);
  if (!call || !call.ringing.has(userId)) return;
  stopRinging(call, [userId]);
  if (call.joined.size <= 1 && call.ringing.size === 0) end(call);
  else void broadcastState(call, call.groupId);
}

export function leaveGroupCall(userId: string, callId: string): void {
  const call = live.get(callId);
  if (!call || !call.joined.delete(userId)) return;
  emitToUsers([...call.joined], 'gcall:left', { callId, userId });
  // Someone who leaves while sharing stops sharing for everyone.
  call.screenAllowed.delete(userId);
  if (call.screenSharer === userId) {
    call.screenSharer = null;
    emitToUsers([...call.joined], 'gcall:screen', { callId, userId, on: false });
  }
  // Nobody to talk to: end it, unless people are still being rung for someone who stayed.
  if (call.joined.size === 0 || (call.joined.size === 1 && call.ringing.size === 0)) end(call);
  else void broadcastState(call, call.groupId);
}

function requireJoined(userId: string, callId: string): GroupCall {
  const call = live.get(callId);
  if (!call) throw notFound('CALL_NOT_FOUND', 'This call has ended.');
  if (!call.joined.has(userId)) throw forbidden('You are not in this call.');
  return call;
}

/** Passes an offer, answer or ICE candidate to one other person in the call. */
export function relayGroupSignal(userId: string, callId: string, to: string, signal: CallSignal): void {
  const call = requireJoined(userId, callId);
  if (!call.joined.has(to)) return; // They just left; nothing to connect to.
  emitToUser(to, 'gcall:signal', { callId, from: userId, signal });
}

export function relayGroupMedia(userId: string, callId: string, muted: boolean, cameraOff: boolean): void {
  const call = requireJoined(userId, callId);
  emitToUsers([...call.joined].filter((id) => id !== userId), 'gcall:media', { callId, userId, muted, cameraOff });
}

/** Who approves screen sharing: the host, or if the host has left, whoever has been in the call longest. */
function screenApprover(call: GroupCall): string | null {
  return call.joined.has(call.hostId) ? call.hostId : ([...call.joined][0] ?? null);
}

/** I want to share my screen: the host shares straight away, anyone else asks the host first. */
export function requestGroupScreen(userId: string, callId: string): { status: 'granted' | 'asked' } {
  const call = requireJoined(userId, callId);
  if (call.type !== 'video') throw badRequest('VALIDATION_ERROR', 'Screens are shared on video calls only.');
  if (call.screenSharer && call.screenSharer !== userId) throw badRequest('SCREEN_BUSY', 'Someone else is sharing their screen.');
  const approver = screenApprover(call);
  if (userId === approver || call.screenAllowed.has(userId)) return { status: 'granted' };
  if (approver) emitToUser(approver, 'gcall:screenAsk', { callId, userId });
  return { status: 'asked' };
}

/** The host allows or declines someone's share request. */
export function answerGroupScreen(userId: string, callId: string, requesterId: string, allow: boolean): void {
  const call = requireJoined(userId, callId);
  if (userId !== screenApprover(call)) throw forbidden('Only the person who started the call can allow screen sharing.');
  if (!call.joined.has(requesterId)) return;
  if (allow) call.screenAllowed.add(requesterId);
  emitToUser(requesterId, 'gcall:screenAnswer', { callId, allow });
}

/** Someone in a group call started or stopped sharing their screen. */
export function relayGroupScreen(userId: string, callId: string, on: boolean): void {
  const call = requireJoined(userId, callId);
  if (on) {
    if (userId !== screenApprover(call) && !call.screenAllowed.has(userId)) throw forbidden('The host has not allowed you to share your screen.');
    if (call.screenSharer && call.screenSharer !== userId) throw badRequest('SCREEN_BUSY', 'Someone else is sharing their screen.');
    call.screenSharer = userId;
  } else {
    if (call.screenSharer === userId) call.screenSharer = null;
    call.screenAllowed.delete(userId);
  }
  emitToUsers([...call.joined].filter((id) => id !== userId), 'gcall:screen', { callId, userId, on });
}

/** A reaction during a group call, passed to everyone else who is in it. */
export function relayGroupReaction(userId: string, callId: string, emoji: string): void {
  const call = requireJoined(userId, callId);
  emitToUsers([...call.joined].filter((id) => id !== userId), 'gcall:reaction', { callId, userId, emoji });
}

export async function currentGroupCall(userId: string, chatId: string): Promise<GroupCallSession | null> {
  const groupId = chatId.startsWith('g') ? chatId.slice(1) : chatId;
  if (!groupId || !(await memberIdsOf(groupId)).includes(userId)) throw forbidden('You are not in this group.');
  const call = callOfGroup(groupId);
  return call ? sessionOf(call) : null;
}

/** All sockets gone: keep their place briefly in case it's a network blip. */
export function handleUserOffline(userId: string): void {
  if (callsOfUser(userId).length === 0) return;
  clearTimeout(graceTimers.get(userId));
  graceTimers.set(
    userId,
    setTimeout(() => {
      graceTimers.delete(userId);
      for (const call of callsOfUser(userId)) leaveGroupCall(userId, call.callId);
    }, RECONNECT_GRACE_MS),
  );
}

/** Back online: cancel the grace timer and ring again for anything still ringing. */
export function handleUserOnline(userId: string): void {
  clearTimeout(graceTimers.get(userId));
  graceTimers.delete(userId);
  for (const call of live.values()) {
    if (call.ringing.has(userId)) void sessionOf(call).then((session) => emitToUser(userId, 'gcall:incoming', session));
  }
}

/** Someone left or was removed from the group: take them out of its call. */
export function handleRemovedFromGroup(userId: string, groupId: string): void {
  const call = callOfGroup(groupId);
  if (!call) return;
  if (call.ringing.has(userId)) stopRinging(call, [userId]);
  leaveGroupCall(userId, call.callId);
}
