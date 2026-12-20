import { Types } from 'mongoose';

import { adminEmails, isAppAdmin } from '../config/admins';
import { OfficialMessageModel, OfficialSeenModel, OfficialSettingsModel } from '../models/Official';
import { PushTokenModel } from '../models/PushToken';
import { UserModel } from '../models/User';
import { emitToAll, emitToUsers } from '../socket/hub';
import type { OfficialMessage, OfficialSettings, OfficialSummary } from '../types/shared';
import { FEATURE_VERSIONS } from '../utils/appVersion';
import { badRequest, notFound } from '../utils/errors';
import { pushToUser } from './push';

/** The name the official chat shows; the app draws its logo and green check. */
export const OFFICIAL_NAME = 'ChatWazobia AI';

async function settings() {
  return (await OfficialSettingsModel.findOne({ key: 'main' }).lean()) ?? { public: false, testers: [] as Types.ObjectId[] };
}

/** Admins and testers always see it; everyone else only once it is public. */
async function canSee(userId: string): Promise<boolean> {
  const current = await settings();
  if (current.public) return true;
  if (current.testers.some((id) => String(id) === userId)) return true;
  const user = await UserModel.findById(userId).select('role email').lean();
  return Boolean(user && isAppAdmin(user));
}

const toDto = (message: { _id: unknown; text: string; createdAt: Date }): OfficialMessage => ({
  _id: String(message._id),
  text: message.text,
  createdAt: message.createdAt.toISOString(),
});

export async function summaryFor(userId: string): Promise<OfficialSummary> {
  if (!(await canSee(userId))) return { visible: false, name: OFFICIAL_NAME, last: null, unread: 0 };
  const [last, seen] = await Promise.all([
    OfficialMessageModel.findOne({}).sort({ createdAt: -1 }).lean(),
    OfficialSeenModel.findOne({ userId }).lean(),
  ]);
  const unread = await OfficialMessageModel.countDocuments(seen ? { createdAt: { $gt: seen.seenAt } } : {});
  return { visible: true, name: OFFICIAL_NAME, last: last ? toDto(last) : null, unread };
}

export async function messagesFor(userId: string, before?: string): Promise<OfficialMessage[]> {
  if (!(await canSee(userId))) throw notFound('NOT_FOUND', 'Not found.');
  const filter = before ? { createdAt: { $lt: new Date(before) } } : {};
  const items = await OfficialMessageModel.find(filter).sort({ createdAt: -1 }).limit(50).lean();
  return items.map(toDto);
}

export async function markSeen(userId: string): Promise<void> {
  await OfficialSeenModel.updateOne({ userId }, { $set: { seenAt: new Date() } }, { upsert: true });
}

// ---- Admin ----

export async function adminSettings(): Promise<OfficialSettings> {
  const current = await settings();
  const testers = await UserModel.find({ _id: { $in: current.testers } }).select('username handle phoneNumber profilePictureUrl').lean();
  return {
    public: current.public,
    testers: testers.map((user) => ({ _id: String(user._id), name: user.username ?? '', handle: user.handle ?? null, phoneNumber: user.phoneNumber, profilePictureUrl: user.profilePictureUrl ?? null })),
  };
}

export async function updateSettings(adminId: string, input: { public?: boolean; testerIds?: string[] }): Promise<OfficialSettings> {
  const changes: Record<string, unknown> = { updatedBy: new Types.ObjectId(adminId) };
  if (input.public !== undefined) changes.public = input.public;
  if (input.testerIds) changes.testers = [...new Set(input.testerIds)].map((id) => new Types.ObjectId(id));
  await OfficialSettingsModel.updateOne({ key: 'main' }, { $set: changes }, { upsert: true });
  // Every open app checks again whether it should show the chat.
  emitToAll('official:changed');
  return adminSettings();
}

/** Who gets a message: everyone once public, else testers and admins. */
async function audience(adminId: string): Promise<string[] | 'all'> {
  const current = await settings();
  if (current.public) return 'all';
  const admins = await UserModel.find({ $or: [{ role: 'admin' }, { email: { $in: [...adminEmails()] } }] }).select('_id').lean();
  const ids = new Set([adminId, ...current.testers.map(String), ...admins.map((user) => String(user._id))]);
  return [...ids];
}

export async function sendOfficial(adminId: string, text: string): Promise<{ message: OfficialMessage; reached: number }> {
  const clean = text.trim();
  if (!clean) throw badRequest('VALIDATION_ERROR', 'Write a message.');
  const created = await OfficialMessageModel.create({ text: clean, sentBy: adminId });
  const message = toDto(created);
  const who = await audience(adminId);
  if (who === 'all') emitToAll('official:message', message);
  else emitToUsers(who, 'official:message', message);
  // Pushes: to everyone with a device when public, else to the testers.
  const ids: string[] = who === 'all' ? (await PushTokenModel.distinct('userId')).map(String) : who;
  let reached = 0;
  for (let index = 0; index < ids.length; index += 25) {
    await Promise.all(
      ids.slice(index, index + 25).map((userId) =>
        pushToUser(userId, () => ({ title: OFFICIAL_NAME, body: clean.slice(0, 160), data: { kind: 'announcement', route: '/official' }, channelId: 'updates' }), { evenIfOpen: true, minAppVersion: FEATURE_VERSIONS.official }),
      ),
    );
    reached += Math.min(25, ids.length - index);
  }
  return { message, reached };
}

export async function deleteOfficial(messageId: string): Promise<void> {
  const removed = await OfficialMessageModel.findByIdAndDelete(messageId);
  if (!removed) throw notFound('NOT_FOUND', 'Message not found.');
  emitToAll('official:changed');
}
