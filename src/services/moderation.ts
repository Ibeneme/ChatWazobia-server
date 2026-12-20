import { GroupModel, groupChatId } from '../models/Group';
import { MessageModel } from '../models/Message';
import { BlockModel, ReportModel, WarningModel, type ReportReason, type WarningDoc } from '../models/Moderation';
import { UserModel } from '../models/User';
import { emitToUser } from '../socket/hub';
import type { AccountWarning, ConversationPeer } from '../types/shared';
import { AppError, badRequest, notFound } from '../utils/errors';
import { resolveConversation, toPeer } from './chat';
import { endCallsBetween } from './calls';
import { pushText, pushToUser } from './push';

/** Distinct people reporting someone within this window trigger an automatic warning. */
const AUTO_WARN_REPORTERS = 3;
const WINDOW_MS = 7 * 24 * 60 * 60_000;

/** True when either person blocked the other. */
export async function isBlockedBetween(a: string, b: string): Promise<boolean> {
  return Boolean(await BlockModel.exists({ $or: [{ userId: a, blockedId: b }, { userId: b, blockedId: a }] }));
}

/** Refuses when either person blocked the other. */
export async function assertNotBlocked(from: string, to: string): Promise<void> {
  if (await isBlockedBetween(from, to)) throw new AppError(403, 'BLOCKED', 'You can’t reach this person.');
}

export async function block(userId: string, targetId: string): Promise<void> {
  if (userId === targetId) throw badRequest('VALIDATION_ERROR', 'You can’t block yourself.');
  if (!(await UserModel.exists({ _id: targetId }))) throw notFound('USER_NOT_FOUND', 'We couldn’t find that person.');
  await BlockModel.updateOne({ userId, blockedId: targetId }, { $setOnInsert: { userId, blockedId: targetId } }, { upsert: true });
  // A call already ringing or under way between us stops too.
  await endCallsBetween(userId, targetId);
}

export async function unblock(userId: string, targetId: string): Promise<void> {
  await BlockModel.deleteOne({ userId, blockedId: targetId });
}

export async function listBlocked(userId: string): Promise<ConversationPeer[]> {
  const blocks = await BlockModel.find({ userId }).sort({ createdAt: -1 });
  const users = await UserModel.find({ _id: { $in: blocks.map((entry) => entry.blockedId) } });
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return blocks.map((entry) => toPeer(byId.get(entry.blockedId) ?? null, entry.blockedId));
}

export const toWarningDto = (warning: WarningDoc): AccountWarning => ({
  _id: String(warning._id),
  reason: warning.reason,
  message: warning.message,
  source: warning.source,
  read: warning.readAt !== null,
  createdAt: warning.createdAt.toISOString(),
});

/** Records a warning and tells the person at once (live, and by push when the app is closed). */
export async function warnUser(userId: string, reason: ReportReason, message: string, source: 'auto' | 'team'): Promise<AccountWarning> {
  const warning = toWarningDto(await WarningModel.create({ userId, reason, message, source }));
  emitToUser(userId, 'warning:new', warning);
  void pushToUser(userId, (language) => ({ title: 'Chat WaZoBia', body: pushText(language, 'warning'), data: { kind: 'warning' }, channelId: 'messages' }), { evenIfOpen: false });
  return warning;
}

/**
 * Reports a person, or flags one of their messages (`messageId`) as spam or abuse. The reporter must be
 * able to see the message. Several different people reporting someone in a week sends them a warning.
 */
export async function report(
  reporterId: string,
  input: { userId?: string; messageId?: string; groupId?: string; reason: ReportReason; note?: string },
): Promise<void> {
  let targetId = input.userId ?? null;
  let messageText: string | null = null;
  let conversationId: string | null = null;
  if (input.groupId) {
    // A whole group: the team reviews it. Filed against its owner, but it never warns them by itself.
    const group = await GroupModel.findById(input.groupId);
    if (!group) throw notFound('CONVERSATION_NOT_FOUND', 'Group not found.');
    if (!group.members.some((member) => member.userId === reporterId)) throw badRequest('VALIDATION_ERROR', 'You can only report a group you are in.');
    const owner = group.members.find((member) => member.role === 'owner')?.userId ?? group.createdBy;
    if (owner === reporterId) throw badRequest('VALIDATION_ERROR', 'You can’t report your own group.');
    await ReportModel.create({
      reporterId,
      targetId: owner,
      reason: input.reason,
      note: `[Group: ${group.name}] ${input.note?.trim() ?? ''}`.trim().slice(0, 500),
      messageId: null,
      messageText: null,
      conversationId: groupChatId(String(group._id)),
    });
    return;
  }
  if (input.messageId) {
    const message = await MessageModel.findOne({ messageId: input.messageId });
    if (!message) throw notFound('MESSAGE_NOT_FOUND', 'Message not found.');
    await resolveConversation(message.messagesArrayID, reporterId); // must be in that chat
    targetId = message.senderId;
    messageText = (message.text ?? '').slice(0, 2000);
    conversationId = message.messagesArrayID;
  }
  if (!targetId) throw badRequest('VALIDATION_ERROR', 'Say who or what you are reporting.');
  if (targetId === reporterId) throw badRequest('VALIDATION_ERROR', 'You can’t report yourself.');
  if (!(await UserModel.exists({ _id: targetId }))) throw notFound('USER_NOT_FOUND', 'We couldn’t find that person.');
  try {
    await ReportModel.create({ reporterId, targetId, reason: input.reason, note: input.note?.trim() ?? '', messageId: input.messageId ?? null, messageText, conversationId });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw badRequest('ALREADY_REPORTED', 'You already reported this message.');
    throw error;
  }

  const since = new Date(Date.now() - WINDOW_MS);
  const reporters = await ReportModel.distinct('reporterId', { targetId, createdAt: { $gte: since } });
  const warnedLately = await WarningModel.exists({ userId: targetId, source: 'auto', createdAt: { $gte: since } });
  if (reporters.length >= AUTO_WARN_REPORTERS && !warnedLately) {
    await warnUser(
      targetId,
      input.reason,
      'Several people reported your messages this week. Please follow the community rules: no spam, scams, harassment or hate. Repeated reports can lead to your account being restricted.',
      'auto',
    );
  }
}

export async function myWarnings(userId: string): Promise<AccountWarning[]> {
  const warnings = await WarningModel.find({ userId }).sort({ createdAt: -1 }).limit(50);
  return warnings.map(toWarningDto);
}

export async function markWarningsRead(userId: string): Promise<void> {
  await WarningModel.updateMany({ userId, readAt: null }, { $set: { readAt: new Date() } });
}
