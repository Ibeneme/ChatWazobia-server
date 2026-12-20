import { randomBytes } from 'crypto';

import { ScheduledCallModel, type ScheduledCallDoc } from '../models/ScheduledCall';
import { UserModel, type UserDoc } from '../models/User';
import { emitToUser } from '../socket/hub';
import { pushText, pushToUser } from './push';
import type { ScheduleCallInput, ScheduledCall, ScheduledCallInvite } from '../types/shared';
import { badRequest, forbidden, notFound } from '../utils/errors';
import { logger } from '../utils/logger';
import { toPeer } from './chat';

const SOON_MS = 5 * 60_000;
const MAX_AHEAD_MS = 366 * 24 * 60 * 60_000;
/** Bookings stay listed for a while after their time, so a late join still works. */
const LISTED_AFTER_MS = 60 * 60_000;

function toDto(call: ScheduledCallDoc, viewerId: string, users: Map<string, UserDoc>): ScheduledCall {
  const mine = call.organizerId === viewerId;
  const otherId = mine ? call.inviteeId : call.organizerId;
  const other = otherId ? users.get(otherId) ?? null : null;
  return {
    _id: String(call._id),
    type: call.type,
    at: call.at.toISOString(),
    note: call.note,
    mine,
    peer: otherId ? toPeer(other, otherId) : null,
    // The organiser sees the name from their own contacts; the invitee sees the organiser's name.
    contactName: mine ? call.contactName || other?.username || call.contactPhone : other?.username || other?.phoneNumber || '',
    contactPhone: mine ? call.contactPhone : other?.phoneNumber ?? '',
  };
}

async function usersFor(calls: ScheduledCallDoc[]): Promise<Map<string, UserDoc>> {
  const ids = [...new Set(calls.flatMap((call) => [call.organizerId, call.inviteeId].filter((id): id is string => Boolean(id))))];
  const users: UserDoc[] = await UserModel.find({ _id: { $in: ids } });
  return new Map(users.map((user) => [String(user._id), user] as const));
}

async function dtoFor(call: ScheduledCallDoc, viewerId: string): Promise<ScheduledCall> {
  return toDto(call, viewerId, await usersFor([call]));
}

export async function listScheduled(userId: string): Promise<ScheduledCall[]> {
  const calls: ScheduledCallDoc[] = await ScheduledCallModel.find({
    status: 'scheduled',
    at: { $gte: new Date(Date.now() - LISTED_AFTER_MS) },
    $or: [{ organizerId: userId }, { inviteeId: userId }],
  })
    .sort({ at: 1 })
    .limit(100);
  const users = await usersFor(calls);
  return calls.map((call) => toDto(call, userId, users));
}

export async function scheduleCall(userId: string, input: ScheduleCallInput): Promise<ScheduledCall> {
  const at = new Date(input.at);
  if (Number.isNaN(at.getTime())) throw badRequest('VALIDATION_ERROR', 'Choose a valid date and time.');
  if (at.getTime() < Date.now() - 60_000) throw badRequest('VALIDATION_ERROR', 'Choose a time in the future.');
  if (at.getTime() > Date.now() + MAX_AHEAD_MS) throw badRequest('VALIDATION_ERROR', 'Choose a time within the next year.');
  let inviteeId: string | null = null;
  if (input.inviteeId) {
    if (input.inviteeId === userId) throw badRequest('VALIDATION_ERROR', 'You cannot schedule a call with yourself.');
    if (!(await UserModel.exists({ _id: input.inviteeId }))) throw notFound('USER_NOT_FOUND', 'This person is not on Chat WaZoBia.');
    inviteeId = input.inviteeId;
  }
  const call = await ScheduledCallModel.create({
    organizerId: userId,
    inviteeId,
    contactName: input.contactName.trim().slice(0, 120),
    contactPhone: input.contactPhone.trim().slice(0, 32),
    type: input.type,
    at,
    note: (input.note ?? '').trim().slice(0, 200),
    // A call booked within five minutes needs no "starting soon" reminder.
    remindedSoon: at.getTime() - Date.now() <= SOON_MS,
  });
  if (inviteeId) emitToUser(inviteeId, 'schedule:changed', { id: String(call._id), scheduledCall: await dtoFor(call, inviteeId) });
  return dtoFor(call, userId);
}

export async function cancelScheduled(userId: string, id: string): Promise<void> {
  const call = await ScheduledCallModel.findById(id).catch(() => null);
  if (!call || call.status !== 'scheduled') throw notFound('NOT_FOUND', 'This scheduled call no longer exists.');
  if (call.organizerId !== userId && call.inviteeId !== userId) throw forbidden('This is not your scheduled call.');
  call.status = 'cancelled';
  await call.save();
  for (const person of [call.organizerId, call.inviteeId]) {
    if (person) emitToUser(person, 'schedule:changed', { id, scheduledCall: null });
  }
}

/** The code in a scheduled call's invite link; only its organiser can share it. */
export async function scheduledInviteCode(userId: string, id: string): Promise<string> {
  const call = await ScheduledCallModel.findById(id).catch(() => null);
  if (!call || call.status !== 'scheduled') throw notFound('NOT_FOUND', 'This scheduled call no longer exists.');
  if (call.organizerId !== userId) throw forbidden('Only the person who booked the call can share it.');
  if (!call.inviteCode) {
    call.inviteCode = randomBytes(9).toString('base64url');
    await call.save();
  }
  return call.inviteCode;
}

async function callByCode(code: string): Promise<ScheduledCallDoc> {
  const call = /^[A-Za-z0-9_-]{8,32}$/.test(code) ? await ScheduledCallModel.findOne({ inviteCode: code }) : null;
  if (!call) throw notFound('NOT_FOUND', 'This invite link is no longer valid.');
  return call;
}

async function inviteDto(call: ScheduledCallDoc, viewerId: string): Promise<ScheduledCallInvite> {
  const organizer = await UserModel.findById(call.organizerId);
  return {
    _id: String(call._id),
    type: call.type,
    at: call.at.toISOString(),
    note: call.note,
    // Anyone with the link sees this, so no phone number.
    organizer: { ...toPeer(organizer, call.organizerId), phoneNumber: '' },
    mine: call.organizerId === viewerId,
    accepted: call.inviteeId === viewerId,
    taken: Boolean(call.inviteeId && call.inviteeId !== viewerId && call.organizerId !== viewerId),
    cancelled: call.status !== 'scheduled' || call.at.getTime() < Date.now() - LISTED_AFTER_MS,
  };
}

export async function previewScheduledInvite(userId: string, code: string): Promise<ScheduledCallInvite> {
  return inviteDto(await callByCode(code), userId);
}

/** What the website shows for a call invite link: who invites you, when, and whether it's still open. */
export async function publicCallInvite(code: string): Promise<{ type: string; at: string; organizerName: string; open: boolean }> {
  const call = await callByCode(code);
  const organizer = await UserModel.findById(call.organizerId).select('username');
  const open = call.status === 'scheduled' && !call.inviteeId && call.at.getTime() > Date.now() - LISTED_AFTER_MS;
  return { type: call.type, at: call.at.toISOString(), organizerName: organizer?.username ?? '', open };
}

/** Takes the invitation: the call shows in my calls and I'm reminded too. One person per call. */
export async function acceptScheduledInvite(userId: string, code: string): Promise<ScheduledCall> {
  const call = await callByCode(code);
  if (call.status !== 'scheduled' || call.at.getTime() < Date.now() - LISTED_AFTER_MS) throw notFound('NOT_FOUND', 'This scheduled call no longer exists.');
  if (call.organizerId === userId) throw badRequest('VALIDATION_ERROR', 'This is your own call.');
  if (call.inviteeId && call.inviteeId !== userId) throw forbidden('Someone else already accepted this invitation.');
  if (!call.inviteeId) {
    // Claimed in one step, so two people opening the link at once can't both get it.
    const claimed = await ScheduledCallModel.updateOne({ _id: call._id, inviteeId: null }, { inviteeId: userId });
    if (claimed.modifiedCount === 0) throw forbidden('Someone else already accepted this invitation.');
    call.inviteeId = userId;
    const me = await UserModel.findById(userId).select('username');
    emitToUser(call.organizerId, 'schedule:changed', { id: String(call._id), scheduledCall: await dtoFor(call, call.organizerId) });
    void pushToUser(call.organizerId, (language) => ({
      title: 'ChatWazobia',
      body: pushText(language, 'scheduledAccepted', me?.username ?? ''),
      data: { kind: 'scheduledCall', scheduledCallId: String(call._id) },
      channelId: 'reminders',
    }));
  }
  const mine = await dtoFor(call, userId);
  emitToUser(userId, 'schedule:changed', { id: String(call._id), scheduledCall: mine });
  return mine;
}

/** Sends the "starts in five minutes" and "starting now" reminders to everyone involved. */
async function sendReminders(): Promise<void> {
  const now = Date.now();
  const due: ScheduledCallDoc[] = await ScheduledCallModel.find({
    status: 'scheduled',
    $or: [
      { remindedSoon: false, at: { $lte: new Date(now + SOON_MS) } },
      { remindedDue: false, at: { $lte: new Date(now) } },
    ],
    at: { $gte: new Date(now - LISTED_AFTER_MS) },
  }).limit(200);
  if (due.length === 0) return;
  const users = await usersFor(due);
  for (const call of due) {
    const when: 'soon' | 'due' = call.at.getTime() <= now ? 'due' : 'soon';
    const update = when === 'due' ? { remindedDue: true, remindedSoon: true } : { remindedSoon: true };
    // Claim the reminder first, so two server processes never both send it.
    const claimed = await ScheduledCallModel.updateOne(
      { _id: call._id, [when === 'due' ? 'remindedDue' : 'remindedSoon']: false },
      update,
    );
    if (claimed.modifiedCount === 0) continue;
    for (const person of [call.organizerId, call.inviteeId]) {
      if (!person) continue;
      const scheduledCall = toDto(call, person, users);
      emitToUser(person, 'schedule:reminder', { scheduledCall, when });
      void pushToUser(person, (language) => ({
        title: scheduledCall.contactName || 'ChatWazobia',
        body: pushText(language, when === 'due' ? 'scheduledNow' : 'scheduledSoon', scheduledCall.contactName),
        data: { kind: 'scheduledCall', scheduledCallId: scheduledCall._id },
        channelId: 'reminders',
        collapseId: `schedule-${scheduledCall._id}`,
      }));
    }
  }
}

let timer: NodeJS.Timeout | null = null;

export function startScheduleReminders(): void {
  if (timer) return;
  timer = setInterval(() => {
    sendReminders().catch((error: unknown) => logger.error('Scheduled call reminders failed', error));
  }, 15_000);
  timer.unref();
}

export function stopScheduleReminders(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
