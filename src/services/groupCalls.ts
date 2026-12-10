import { GroupModel, groupChatId } from '../models/Group';
import { UserModel } from '../models/User';
import { emitToUser, emitToUsers } from '../socket/hub';
import { GROUP_CALL_MAX, type CallSignal, type CallType, type GroupCallSession } from '../types/shared';
import { env } from '../config/env';
import { AppError, badRequest, forbidden, notFound } from '../utils/errors';
import { logger } from '../utils/logger';
import { toPeer } from './chat';
import { pushText, pushToUser } from './push';

const RING_TIMEOUT_MS = env.CALL_RING_SECONDS * 1000;
/** A dropped participant gets this long to come back before they are taken out of the call. */
const RECONNECT_GRACE_MS = 20_000;

interface GroupCall {
  callId: string;
  groupId: string;
  groupName: string;
  type: CallType;
  hostId: string;
  joined: Set<string>;
  ringing: Set<string>;
  startedAt: Date;
  ringTimer: NodeJS.Timeout | null;
}

/** Live group calls by call id. One call per group at a time. */
const live = new Map<string, GroupCall>();
const graceTimers = new Map<string, NodeJS.Timeout>();

const callOfGroup = (groupId: string) => [...live.values()].find((call) => call.groupId === groupId);
const callsOfUser = (userId: string) => [...live.values()].filter((call) => call.joined.has(userId));

async function memberIdsOf(groupId: string): Promise<string[]> {
  const group = await GroupModel.findById(groupId).select('members.userId').lean();
  return group ? group.members.map((member) => String(member.userId)) : [];
}

async function sessionOf(call: GroupCall): Promise<GroupCallSession> {
  const ids = [...call.joined];
  const users = await UserModel.find({ _id: { $in: ids } });
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return {
    callId: call.callId,
    messagesArrayID: groupChatId(call.groupId),
    groupName: call.groupName,
    type: call.type,
    hostId: call.hostId,
    participants: ids.map((id) => toPeer(byId.get(id) ?? null, id)),
    ringingIds: [...call.ringing],
    startedAt: call.startedAt.toISOString(),
  };
}

/** Tells every member of the group who is in its call, so the chat can offer "Join". */
async function broadcastState(call: GroupCall | null, groupId: string): Promise<void> {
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
    startedAt: new Date(),
    ringTimer: null,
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
  emitToUsers(invited, 'gcall:incoming', session);
  const caller = session.participants[0]?.name ?? '';
  for (const id of invited) {
    void pushToUser(id, (language) => ({
      title: `${group.name} · ${caller}`,
      body: pushText(language, call.type === 'video' ? 'incomingVideo' : 'incomingAudio'),
      data: { kind: 'groupCall', callId: call.callId, groupId: groupChatId(groupId) },
      channelId: 'calls',
      collapseId: `gcall-${call.callId}`,
      ttl: Math.round(RING_TIMEOUT_MS / 1000),
    }));
  }
  await broadcastState(call, groupId);
  return session;
}

/** Joins a running call. Any member of the group may join, rung or not. */
export async function joinGroupCall(userId: string, callId: string): Promise<GroupCallSession> {
  const call = live.get(callId);
  if (!call) throw notFound('CALL_NOT_FOUND', 'This call has ended.');
  const members = await memberIdsOf(call.groupId);
  if (!members.includes(userId)) throw forbidden('You are not in this group.');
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

export async function currentGroupCall(userId: string, chatId: string): Promise<GroupCallSession | null> {
  const groupId = chatId.startsWith('g') ? chatId.slice(1) : chatId;
  if (!(await memberIdsOf(groupId)).includes(userId)) throw forbidden('You are not in this group.');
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
