import path from 'path';
import { Types } from 'mongoose';
import { ConversationModel } from '../models/Conversation';
import { GroupModel, groupChatId, groupIdOfChat, type GroupDoc } from '../models/Group';
import { RECALL_WINDOW_MS, MessageModel, toMessageDto, type MessageDoc } from '../models/Message';
import { deletedReaderEmails } from '../config/admins';
import { CreditTransferModel } from '../models/CreditTransfer';
import { ProProfileModel } from '../models/ProProfile';
import { UploadModel } from '../models/Upload';
import { UserModel, type UserDoc } from '../models/User';
import { UserContactsModel, type IStoredContact } from '../models/UserContacts';
import { emitToUser, emitToUsers } from '../socket/hub';
import type {
  ContactEntry,
  Conversation,
  ConversationPeer,
  DeviceContact,
  Message,
  MessageStatusPayload,
  SendMessagePayload,
} from '../types/shared';
import { AppError, badRequest, forbidden, notFound } from '../utils/errors';
import { logger } from '../utils/logger';
import { legacyForms, normalizePhone, regionOf } from '../utils/phone';
import { isSupportedLanguage } from '../config/languages';
import { aiConfigured, synthesizeSpeech, transcribeAudio, translateText } from './openai';
import { withCredits } from './credits';
import { groupSummary } from './groups';
import { isOnline } from './presence';
import { assertNotBlocked } from './moderation';
import { pushText, pushToUser } from './push';
import { isOpenTableOf } from './ayo';
import { readFile, removeFile, saveFile } from './storage';

const OBJECT_ID = /^[a-f0-9]{24}$/;

// ───────────────────────── Conversations ─────────────────────────

/** Order-independent id for a 1-to-1 conversation. */
export function conversationIdFor(a: string, b: string): string {
  return [a, b].sort().join('');
}

export interface ResolvedChat {
  messagesArrayID: string;
  /** The other person in a one-to-one chat; null in a group. */
  peerId: string | null;
  /** Everyone else who receives messages sent here. */
  recipients: string[];
  group: GroupDoc | null;
}

/**
 * Validates a conversation id and that `userId` takes part in it. One-to-one ids are two user ids
 * in either order (the previous server used `${me}${them}`); group ids are "g" plus the group id.
 */
export async function resolveConversation(chatId: string, userId: string): Promise<ResolvedChat> {
  const groupId = groupIdOfChat(chatId);
  if (groupId) {
    const group = await GroupModel.findById(groupId);
    if (!group) throw notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
    if (!group.members.some((member) => member.userId === userId)) throw forbidden('You are not part of this conversation.');
    const recipients = group.members.map((member) => member.userId).filter((id) => id !== userId);
    return { messagesArrayID: chatId, peerId: null, recipients, group };
  }
  const first = chatId.slice(0, 24);
  const second = chatId.slice(24);
  if (chatId.length !== 48 || !OBJECT_ID.test(first) || !OBJECT_ID.test(second) || first === second) {
    throw notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
  }
  if (first !== userId && second !== userId) throw forbidden('You are not part of this conversation.');
  const peerId = first === userId ? second : first;
  return { messagesArrayID: conversationIdFor(first, second), peerId, recipients: [peerId], group: null };
}

export function toPeer(user: UserDoc | null, fallbackId: string): ConversationPeer {
  return {
    _id: user ? String(user._id) : fallbackId,
    name: user?.username || user?.phoneNumber || 'Unknown',
    phoneNumber: user?.phoneNumber ?? '',
    profilePictureUrl: user?.profilePictureUrl ?? null,
    online: !user?.deletedAt && isOnline(fallbackId),
    lastSeen: user?.lastSeen && !user.deletedAt ? user.lastSeen.toISOString() : null,
    deleted: Boolean(user?.deletedAt),
  };
}

/** When I deleted this chat for myself, if I did: nothing up to then is shown to me. */
async function clearedAt(userId: string, messagesArrayID: string): Promise<Date | null> {
  const user = await UserModel.findById(userId).select('clearedChats').lean();
  const cleared = (user?.clearedChats as Record<string, Date> | undefined)?.[messagesArrayID];
  return cleared ? new Date(cleared) : null;
}

async function hiddenAt(userId: string, messagesArrayID: string): Promise<Date | null> {
  const user = await UserModel.findById(userId).select('hiddenChats').lean();
  const hidden = (user?.hiddenChats as Record<string, Date> | undefined)?.[messagesArrayID];
  return hidden ? new Date(hidden) : null;
}

async function buildConversation(messagesArrayID: string, userId: string, wantHidden = false): Promise<Conversation | null> {
  const conversation = await ConversationModel.findOne({ messagesArrayID });
  if (!conversation) return null;
  // Deleted for me and nothing new since: it stays out of my list.
  const cleared = await clearedAt(userId, messagesArrayID);
  if (cleared && conversation.lastMessageAt <= cleared) return null;
  // Hidden chats live only in the hidden list, new messages and all, until unhidden.
  const hidden = await hiddenAt(userId, messagesArrayID);
  if (Boolean(hidden) !== wantHidden) return null;
  const groupId = groupIdOfChat(messagesArrayID);
  if (groupId) {
    const [group, last] = await Promise.all([
      GroupModel.findById(groupId),
      MessageModel.findOne({ messagesArrayID }).sort({ createdAt: -1 }),
    ]);
    if (!group || !group.members.some((member) => member.userId === userId)) return null;
    const summary = await groupSummary(group, userId);
    return {
      messagesArrayID,
      peer: { _id: String(group._id), name: group.name, phoneNumber: '', profilePictureUrl: group.avatarUrl, online: false, lastSeen: null },
      group: summary,
      lastMessage: last ? toMessageDto(last) : null,
      unreadCount: conversation.unread.get(userId) ?? 0,
      updatedAt: conversation.lastMessageAt.toISOString(),
    };
  }
  const peerId = conversation.participants.find((id) => id !== userId) ?? userId;
  const [peer, last] = await Promise.all([
    UserModel.findById(peerId),
    conversation.lastMessageId
      ? MessageModel.findOne({ messagesArrayID, messageId: conversation.lastMessageId })
      : MessageModel.findOne({ messagesArrayID }).sort({ createdAt: -1 }),
  ]);
  return {
    messagesArrayID,
    peer: toPeer(peer, peerId),
    group: null,
    lastMessage: last ? toMessageDto(last) : null,
    unreadCount: conversation.unread.get(userId) ?? 0,
    updatedAt: conversation.lastMessageAt.toISOString(),
  };
}

export async function notifyConversation(messagesArrayID: string, userIds: readonly string[]): Promise<void> {
  await Promise.all(
    userIds.map(async (userId) => {
      const conversation = await buildConversation(messagesArrayID, userId);
      if (conversation) emitToUser(userId, 'conversationUpdated', conversation);
    }),
  );
}

/** My hidden chats, newest first (the phrase is checked by the caller). */
export async function listHiddenConversations(userId: string): Promise<Conversation[]> {
  const user = await UserModel.findById(userId).select('hiddenChats').lean();
  const ids = Object.keys((user?.hiddenChats as Record<string, Date> | undefined) ?? {});
  if (ids.length === 0) return [];
  const conversations = await ConversationModel.find({ messagesArrayID: { $in: ids }, participants: userId }).sort({ lastMessageAt: -1 });
  const built = await Promise.all(conversations.map((c) => buildConversation(c.messagesArrayID, userId, true)));
  return built.filter((conversation): conversation is Conversation => conversation !== null);
}

/** Puts a hidden chat back in my list. */
export async function unhideChatForMe(userId: string, chatId: string): Promise<UserDoc> {
  const { messagesArrayID } = await resolveConversation(chatId, userId);
  const user = await UserModel.findById(userId);
  if (!user) throw notFound('USER_NOT_FOUND', 'Account not found.');
  user.hiddenChats.delete(messagesArrayID);
  await user.save();
  void notifyConversation(messagesArrayID, [userId]);
  return user;
}

export async function listConversations(userId: string): Promise<Conversation[]> {
  const conversations = await ConversationModel.find({ participants: userId }).sort({ lastMessageAt: -1 }).limit(200);
  const built = await Promise.all(conversations.map((c) => buildConversation(c.messagesArrayID, userId)));
  return built.filter((conversation): conversation is Conversation => conversation !== null);
}

/** Opens (or creates) the conversation with another registered user. */
export async function openDirectConversation(
  userId: string,
  target: { userId?: string; phoneNumber?: string },
): Promise<Conversation> {
  let peer: UserDoc | null = null;
  if (target.userId) {
    peer = await UserModel.findById(target.userId);
  } else if (target.phoneNumber) {
    const me = await UserModel.findById(userId);
    const normalized = normalizePhone(target.phoneNumber, me ? regionOf(me.phoneNumber) : undefined);
    if (!normalized) throw badRequest('INVALID_PHONE', 'Enter a valid phone number.');
    peer = await UserModel.findOne({ phoneNumber: { $in: legacyForms(normalized) } });
  }
  if (!peer) throw notFound('NOT_ON_CHATWAZOBIA', 'This person is not on Chat WaZoBia yet.');
  const peerId = String(peer._id);
  if (peerId === userId) throw badRequest('VALIDATION_ERROR', 'You cannot start a chat with yourself.');

  const messagesArrayID = conversationIdFor(userId, peerId);
  await ConversationModel.updateOne(
    { messagesArrayID },
    { $setOnInsert: { messagesArrayID, participants: [userId, peerId].sort(), lastMessageAt: new Date() } },
    { upsert: true },
  );
  const conversation = await buildConversation(messagesArrayID, userId);
  if (!conversation) throw notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
  return conversation;
}

// ───────────────────────── Contacts ─────────────────────────

function toContactEntries(contacts: IStoredContact[], users: Map<string, UserDoc>): ContactEntry[] {
  return contacts.map((contact) => {
    const user = contact.contactUserId ? users.get(contact.contactUserId) : undefined;
    return {
      contactName: contact.contactName,
      phoneNumber: contact.phoneNumber,
      recordID: contact.recordID,
      contactUserId: contact.contactUserId,
      messagesArrayID: contact.messagesArrayID,
      contactImage: user?.profilePictureUrl ?? null,
      online: contact.contactUserId ? isOnline(contact.contactUserId) : false,
      lastSeen: user?.lastSeen ? user.lastSeen.toISOString() : null,
    };
  });
}

/** Record ids of contacts typed in by hand; these survive address-book syncs. */
const MANUAL_PREFIX = 'manual:';

async function requireUser(userId: string): Promise<UserDoc> {
  const me = await UserModel.findById(userId);
  if (!me) throw notFound('USER_NOT_FOUND', 'User not found.');
  return me;
}

/** Matches every entry against registered users, saves the list and returns it. */
async function linkAndStore(userId: string, entries: DeviceContact[]): Promise<ContactEntry[]> {
  const lookup = new Map<string, string>();
  for (const { phoneNumber } of entries) {
    for (const form of phoneNumber.startsWith('+') ? legacyForms(phoneNumber) : [phoneNumber]) lookup.set(form, phoneNumber);
  }
  const registered = lookup.size > 0 ? await UserModel.find({ phoneNumber: { $in: [...lookup.keys()] } }) : [];
  const usersByPhone = new Map<string, UserDoc>();
  const usersById = new Map<string, UserDoc>();
  for (const user of registered) {
    const key = lookup.get(user.phoneNumber);
    if (key) usersByPhone.set(key, user);
    usersById.set(String(user._id), user);
  }

  const stored: IStoredContact[] = entries.map((contact) => {
    const user = usersByPhone.get(contact.phoneNumber);
    const contactUserId = user && String(user._id) !== userId ? String(user._id) : null;
    return {
      contactName: contact.contactName,
      phoneNumber: contact.phoneNumber,
      recordID: contact.recordID,
      contactUserId,
      messagesArrayID: contactUserId ? conversationIdFor(userId, contactUserId) : null,
      updatedAt: new Date(),
    };
  });

  await UserContactsModel.updateOne({ userId }, { $set: { contacts: stored } }, { upsert: true });
  return toContactEntries(stored, usersById);
}

async function storedContacts(userId: string): Promise<DeviceContact[]> {
  const record = await UserContactsModel.findOne({ userId });
  return (record?.contacts ?? []).map((contact) => ({
    contactName: contact.contactName,
    phoneNumber: contact.phoneNumber,
    recordID: contact.recordID,
  }));
}

/**
 * Replaces the address-book part of the user's contacts and links entries to registered
 * users. Contacts the user added by hand are kept.
 */
export async function syncContacts(userId: string, contacts: DeviceContact[]): Promise<ContactEntry[]> {
  const me = await requireUser(userId);
  const region = regionOf(me.phoneNumber);

  const unique = new Map<string, DeviceContact>();
  for (const contact of contacts) {
    if (contact.recordID.startsWith(MANUAL_PREFIX)) continue;
    const phoneNumber = normalizePhone(contact.phoneNumber, region) ?? contact.phoneNumber.replace(/[^\d+]/g, '');
    if (!phoneNumber || phoneNumber === me.phoneNumber || unique.has(phoneNumber)) continue;
    unique.set(phoneNumber, { contactName: contact.contactName.trim(), phoneNumber, recordID: contact.recordID });
  }
  for (const manual of await storedContacts(userId)) {
    if (manual.recordID.startsWith(MANUAL_PREFIX) && !unique.has(manual.phoneNumber)) unique.set(manual.phoneNumber, manual);
  }
  return linkAndStore(userId, [...unique.values()]);
}

/** Saves a contact typed in by the user. An existing entry for the number is renamed. */
export async function addManualContact(userId: string, contactName: string, rawPhone: string): Promise<ContactEntry[]> {
  const me = await requireUser(userId);
  const phoneNumber = normalizePhone(rawPhone, regionOf(me.phoneNumber));
  if (!phoneNumber) throw badRequest('INVALID_PHONE', 'Enter a valid phone number.');
  if (phoneNumber === me.phoneNumber) throw badRequest('VALIDATION_ERROR', 'You cannot add your own number.');

  const entries = await storedContacts(userId);
  const name = contactName.trim() || phoneNumber;
  const existing = entries.find((entry) => entry.phoneNumber === phoneNumber);
  if (existing) existing.contactName = name;
  else entries.push({ contactName: name, phoneNumber, recordID: `${MANUAL_PREFIX}${crypto.randomUUID()}` });
  return linkAndStore(userId, entries);
}

/** Removes a contact the user added by hand. Address-book entries are managed on the device. */
export async function removeManualContact(userId: string, recordID: string): Promise<ContactEntry[]> {
  if (!recordID.startsWith(MANUAL_PREFIX)) throw badRequest('VALIDATION_ERROR', 'Only contacts added in the app can be removed here.');
  const entries = await storedContacts(userId);
  return linkAndStore(userId, entries.filter((entry) => entry.recordID !== recordID));
}

/** Returns the saved contacts, re-checking which of them have joined since the last sync. */
export async function getContacts(userId: string): Promise<ContactEntry[]> {
  return linkAndStore(userId, await storedContacts(userId));
}

/** When someone registers, everyone who has their number sees them appear as a contact. */
export async function linkNewUserToContacts(user: UserDoc): Promise<void> {
  const userId = String(user._id);
  const owners = await UserContactsModel.find({ 'contacts.phoneNumber': { $in: legacyForms(user.phoneNumber) } });
  await Promise.all(
    owners.map(async (owner) => {
      const ownerId = String(owner.userId);
      if (ownerId === userId) return;
      let changed = false;
      for (const contact of owner.contacts) {
        if (legacyForms(user.phoneNumber).includes(contact.phoneNumber) && contact.contactUserId !== userId) {
          contact.contactUserId = userId;
          contact.messagesArrayID = conversationIdFor(ownerId, userId);
          changed = true;
        }
      }
      if (!changed) return;
      await owner.save();
      emitToUser(ownerId, 'contactsUpdated', await getContacts(ownerId));
    }),
  );
}

// ───────────────────────── Messages ─────────────────────────

export async function getMessages(
  userId: string,
  groupId: string,
  options: { before?: Date; limit: number },
): Promise<Message[]> {
  const { messagesArrayID } = await resolveConversation(groupId, userId);
  const filter: Record<string, unknown> = { messagesArrayID };
  if (options.before) filter.createdAt = { $lt: options.before };
  const cleared = await clearedAt(userId, messagesArrayID);
  if (cleared) filter.createdAt = { ...(filter.createdAt as object | undefined), $gt: cleared };
  const messages = await MessageModel.find(filter).sort({ createdAt: -1 }).limit(options.limit);
  const revealDeleted = (await deletedReaderIds()).has(userId);
  return messages.reverse().map((message) => toMessageDto(message, { revealDeleted }));
}

export type SharedKind = 'media' | 'voice' | 'links';

/** Photos, voice notes or messages with web links in one conversation, newest first. */
export async function getSharedMessages(
  userId: string,
  groupId: string,
  options: { kind: SharedKind; before?: Date; limit: number },
): Promise<Message[]> {
  const { messagesArrayID } = await resolveConversation(groupId, userId);
  const filter: Record<string, unknown> = { messagesArrayID, deleteTrue: { $ne: true } };
  if (options.kind === 'media') Object.assign(filter, { type: { $in: ['image', 'video'] }, viewOnce: { $ne: true } });
  if (options.kind === 'voice') filter.type = 'voice';
  if (options.kind === 'links') Object.assign(filter, { type: 'text', text: { $regex: /https?:\/\/\S+/i } });
  if (options.before) filter.createdAt = { $lt: options.before };
  const messages = await MessageModel.find(filter).sort({ createdAt: -1 }).limit(options.limit);
  return messages.map((message) => toMessageDto(message));
}

async function findOwnedMessage(messageId: string, userId: string): Promise<MessageDoc> {
  const message = await MessageModel.findOne({ messageId, $or: [{ senderId: userId }, { receiverId: userId }] });
  if (message) return message;
  // Someone who joined a group later can still translate or play its earlier messages.
  const groupMessage = await MessageModel.findOne({ messageId, messagesArrayID: /^g/ });
  const groupId = groupMessage ? groupIdOfChat(groupMessage.messagesArrayID) : null;
  if (groupMessage && groupId && (await GroupModel.exists({ _id: groupId, 'members.userId': userId }))) return groupMessage;
  throw notFound('MESSAGE_NOT_FOUND', 'Message not found.');
}

const participantsOf = (message: MessageDoc): string[] => [...new Set([message.senderId, ...message.receiverId])];

/** Tells the recipient about a message when the app is not open on their screen. */
async function pushNewMessage(senderId: string, recipientId: string, message: MessageDoc, groupName?: string): Promise<void> {
  // Muted chats stay quiet until the mute runs out.
  const recipient = await UserModel.findById(recipientId).select('mutedChats hiddenChats').lean();
  const muted = (recipient?.mutedChats as Record<string, Date> | undefined)?.[message.messagesArrayID];
  if (muted && new Date(muted).getTime() > Date.now()) return;
  // A hidden chat gives nothing away: no name, no words.
  if ((recipient?.hiddenChats as Record<string, Date> | undefined)?.[message.messagesArrayID]) {
    await pushToUser(recipientId, (language) => ({ title: 'ChatWazobia', body: pushText(language, 'newMessage'), data: { kind: 'announcement', route: '/chats/hidden' }, channelId: 'messages' }));
    return;
  }
  const sender = await UserModel.findById(senderId).select('username phoneNumber');
  const name = sender?.username || sender?.phoneNumber || 'ChatWazobia';
  await pushToUser(recipientId, (language) => ({
    title: groupName ? `${groupName} · ${name}` : name,
    body:
      message.type === 'voice'
        ? pushText(language, 'voiceNote')
        : message.viewOnce
          ? `${pushText(language, 'viewOnce')} · ${pushText(language, message.type === 'video' ? 'video' : 'photo')}`
          : message.type === 'image' || message.type === 'video'
            ? message.text || pushText(language, message.type === 'video' ? 'video' : 'photo')
          : message.text.length > 160
            ? `${message.text.slice(0, 157)}…`
            : message.text,
    data: { kind: 'message', groupId: message.messagesArrayID },
    channelId: 'messages',
  }));
}

function broadcastMessage(message: MessageDoc): Message {
  const dto = toMessageDto(message);
  const people = participantsOf(message);
  if (!message.deleteTrue) {
    emitToUsers(people, 'newMessage', dto);
    return dto;
  }
  // A deleted message: readers allowed to see deleted words get them; everyone else sees it deleted.
  void deletedReadersAmong(people).then((readers) => {
    const others = people.filter((id) => !readers.has(id));
    emitToUsers(others, 'newMessage', dto);
    if (readers.size) emitToUsers([...readers], 'newMessage', toMessageDto(message, { revealDeleted: true }));
  });
  return dto;
}

/** Ids of accounts allowed to read deleted messages, looked up by email and kept for a few minutes. */
let readerIds: { ids: Set<string>; at: number } | null = null;
async function deletedReaderIds(): Promise<Set<string>> {
  if (readerIds && Date.now() - readerIds.at < 5 * 60_000) return readerIds.ids;
  const emails = [...deletedReaderEmails()];
  const users = emails.length ? await UserModel.find({ email: { $in: emails } }).select('_id').lean() : [];
  readerIds = { ids: new Set(users.map((user) => String(user._id))), at: Date.now() };
  return readerIds.ids;
}
async function deletedReadersAmong(people: readonly string[]): Promise<Set<string>> {
  const ids = await deletedReaderIds();
  return new Set(people.filter((id) => ids.has(id)));
}

/** Plain text for a call log, for previews and older apps: "Missed voice call", "Video call · 4m 34s". */
function callLogSummary(log: NonNullable<ServerParts['callLog']>): string {
  const kind = log.type === 'video' ? 'video call' : 'voice call';
  if (log.outcome === 'missed') return `Missed ${kind}`;
  if (log.outcome === 'declined') return `Declined ${kind}`;
  const m = Math.floor(log.durationSeconds / 60), sec = log.durationSeconds % 60;
  return `${kind.charAt(0).toUpperCase()}${kind.slice(1)} · ${m ? `${m}m ${sec}s` : `${sec}s`}`;
}

/** Logs a finished one-to-one call in the two people's chat, posted as the caller. */
export async function postCallLog(callerId: string, calleeId: string, log: NonNullable<ServerParts['callLog']>): Promise<void> {
  try {
    await sendMessage(callerId, { groupId: conversationIdFor(callerId, calleeId), messageId: crypto.randomUUID(), type: 'text', message: callLogSummary(log) }, { callLog: log });
  } catch (error) {
    logger.error(`Could not log call ${log.callId} in chat`, error);
  }
}

/** Parts of a message only the server may set (never taken from what an app sends). */
interface ServerParts {
  credits?: { transferId: string; amount: number; recipients?: { userId: string; name: string }[] };
  callLog?: { callId: string; type: 'audio' | 'video'; outcome: 'missed' | 'declined' | 'completed'; durationSeconds: number };
  captureNotice?: { kind: 'screenshot' | 'recording' };
}

export async function sendMessage(userId: string, payload: SendMessagePayload, server: ServerParts = {}): Promise<Message> {
  const chat = await resolveConversation(payload.groupId, userId);
  const { messagesArrayID, peerId, recipients, group } = chat;
  // A forward copies a message from a chat I'm in; nothing about its content is taken from the app.
  let source: MessageDoc | null = null;
  if (payload.forward) {
    await resolveConversation(payload.forward.messagesArrayID, userId);
    source = await MessageModel.findOne({ messagesArrayID: payload.forward.messagesArrayID, messageId: payload.forward.messageId });
    const cleared = source ? await clearedAt(userId, payload.forward.messagesArrayID) : null;
    if (!source || source.deleteTrue || (cleared && source.createdAt <= cleared)) throw notFound('MESSAGE_NOT_FOUND', 'That message no longer exists.');
    if (source.viewOnce || source.credits || source.callLog || source.gameInvite || source.profileCard || source.contactCard) {
      throw badRequest('CANNOT_FORWARD', 'This message cannot be forwarded.');
    }
  }
  const type = source ? source.type : payload.type ?? 'text';
  const text = source ? source.text : (payload.message ?? '').trim();

  const existing = await MessageModel.findOne({ messagesArrayID, messageId: payload.messageId });
  if (existing) {
    if (existing.senderId !== userId) throw forbidden('Message id already in use.');
    return toMessageDto(existing); // Retry of a message that already arrived.
  }

  if (peerId) {
    const peer = await UserModel.findById(peerId).select('deletedAt');
    if (!peer) throw notFound('USER_NOT_FOUND', 'Recipient not found.');
    if (peer.deletedAt) throw badRequest('ACCOUNT_DELETED', 'This account was deleted.');
  }
  if (peerId) await assertNotBlocked(userId, peerId);
  let parent: GroupDoc | null = null;
  if (payload.alsoToParent) {
    const role = group?.members.find((member) => member.userId === userId)?.role;
    if (!group?.parentGroupId || role === 'member' || !role) throw forbidden('Only team admins can post to the parent group.');
    parent = await GroupModel.findById(group.parentGroupId);
    if (!parent?.members.some((member) => member.userId === userId)) throw forbidden('You are not in the parent group.');
  }

  let media: MessageDoc['media'] = null;
  if (source) {
    if (type !== 'text' && !source.media?.url) throw badRequest('CANNOT_FORWARD', 'This message cannot be forwarded.');
    media = type === 'text' ? null : source.media;
  } else if (type === 'text') {
    if (!text) throw badRequest('VALIDATION_ERROR', 'Message text is required.');
  } else {
    const upload = payload.media
      ? await UploadModel.findOne({ path: payload.media.path, userId, kind: type })
      : null;
    if (!payload.media || !upload) {
      throw badRequest('UPLOAD_INVALID', 'Upload the file before sending this message.');
    }
    media = {
      url: upload.url,
      path: upload.path,
      mimeType: upload.mimeType,
      size: upload.size,
      durationMs: payload.media.durationMs ?? null,
      waveform: (payload.media.waveform ?? []).slice(0, 64).map((value) => Math.min(1, Math.max(0, value))),
      width: payload.media.width ?? upload.width ?? null,
      height: payload.media.height ?? upload.height ?? null,
      posterUrl: upload.posterUrl ?? null,
      posterPath: upload.posterPath ?? null,
    };
    if (type === 'video') media.durationMs = upload.durationMs ?? media.durationMs;
  }

  let repliedMessage: string | null = null;
  if (payload.repliedMessageId) {
    const original = await MessageModel.findOne({ messagesArrayID, messageId: payload.repliedMessageId });
    if (!original) throw notFound('MESSAGE_NOT_FOUND', 'The message you replied to no longer exists.');
    repliedMessage =
      original.type === 'voice' ? original.transcription?.text || '🎤' : original.viewOnce ? '①' : original.type === 'image' ? original.text || '📷' : original.type === 'video' ? original.text || '🎬' : original.text;
  }

  // An invite must point at a table the sender has open, so nobody can hand out someone else's code.
  if (payload.gameInvite && !isOpenTableOf(userId, payload.gameInvite.code)) {
    throw notFound('GAME_NOT_FOUND', 'That game table is no longer open.');
  }

  // A profile card is a snapshot of the sender's own profile, taken now.
  let profileCard: Message['profileCard'] = null;
  if (payload.shareProfile) {
    const [profile, me] = await Promise.all([ProProfileModel.findOne({ userId }), UserModel.findById(userId).select('username handle profilePictureUrl')]);
    if (!profile || !me) throw badRequest('PROFILE_NOT_SET', 'Set up your professional profile first.');
    profileCard = { userId, name: me.username ?? '', handle: me.handle ?? null, title: profile.title, profilePictureUrl: me.profilePictureUrl ?? null };
  }

  // A shared contact: the server finds out whether that number is on ChatWazobia.
  let contactCard: MessageDoc['contactCard'] = null;
  if (payload.shareContact && !source) {
    const me = await UserModel.findById(userId).select('phoneNumber');
    const shared = payload.shareContact;
    // Someone I chat with is shared by account; a phone contact by number.
    const byId = shared.userId ? await UserModel.findById(shared.userId).select('phoneNumber profilePictureUrl') : null;
    const normalized = byId ? byId.phoneNumber : normalizePhone(shared.phoneNumber ?? '', me ? regionOf(me.phoneNumber) : undefined);
    const found = byId ?? (normalized ? await UserModel.findOne({ phoneNumber: { $in: legacyForms(normalized) } }).select('profilePictureUrl') : null);
    if (!normalized && !shared.phoneNumber) throw notFound('USER_NOT_FOUND', 'That person could not be found.');
    contactCard = {
      name: shared.name,
      phoneNumber: normalized ?? shared.phoneNumber ?? '',
      userId: found ? String(found._id) : null,
      profilePictureUrl: found?.profilePictureUrl ?? null,
    };
  }

  const recipientOnline = peerId !== null && isOnline(peerId);
  const now = new Date();
  const message = await MessageModel.create({
    messageId: payload.messageId,
    messagesArrayID,
    type,
    // Cards carry a plain summary for previews, pushes and older apps.
    text: server.callLog ? callLogSummary(server.callLog) : contactCard ? `👤 ${contactCard.name} · ${contactCard.phoneNumber}` : profileCard ? `🪪 ${profileCard.name}${profileCard.title ? ` · ${profileCard.title}` : ''}` : server.credits
        ? server.credits.recipients?.length
          ? `🪙 ${server.credits.amount} CWC × ${server.credits.recipients.length}`
          : `🪙 ${server.credits.amount} CWC`
        : text,
    senderId: userId,
    receiverId: recipients,
    status: recipientOnline ? 'delivered' : 'sent',
    deliveredAt: recipientOnline ? now : null,
    media,
    transcription:
      type !== 'voice' ? null : source?.transcription?.status === 'done' ? source.transcription : { status: aiConfigured() ? 'pending' : 'failed', text: '', language: null },
    repliedMessageId: payload.repliedMessageId ?? null,
    repliedMessage,
    replyTrue: Boolean(payload.repliedMessageId),
    viewOnce: !source && Boolean(payload.viewOnce) && (type === 'image' || type === 'video'),
    forwarded: Boolean(source),
    gameInvite: payload.gameInvite && type === 'text' ? { game: 'ayo', code: payload.gameInvite.code.toUpperCase() } : null,
    credits: server.credits ?? null,
    profileCard,
    contactCard,
    callLog: server.callLog ?? null,
    captureNotice: server.captureNotice ?? null,
  });

  await ConversationModel.updateOne(
    { messagesArrayID },
    {
      $setOnInsert: { messagesArrayID, participants: [userId, ...recipients].sort() },
      $set: { lastMessageId: message.messageId, lastMessageAt: now },
      $inc: Object.fromEntries(recipients.map((id) => [`unread.${id}`, 1])),
    },
    { upsert: true },
  );

  const dto = broadcastMessage(message);
  void notifyConversation(messagesArrayID, [userId, ...recipients]);
  // A call log needs no push of its own: the call already rang, and a missed call has its own push.
  // Call logs and capture notices have their own pushes.
  if (!server.callLog && !server.captureNotice) for (const id of recipients) void pushNewMessage(userId, id, message, group?.name);
  if (type === 'voice' && aiConfigured() && message.transcription?.status === 'pending') void transcribeVoiceNote(message);
  else if (!server.credits && !profileCard && !contactCard && !server.callLog && !server.captureNotice) for (const id of recipients) void autoTranslateFor(message, id);
  if (parent && group) void announceToParent(userId, message, group, parent);
  return dto;
}

/** Posts a copy of a team message in the team's parent group, marked with the team's name. */
async function announceToParent(userId: string, original: MessageDoc, team: GroupDoc, parent: GroupDoc): Promise<void> {
  try {
    const messagesArrayID = groupChatId(String(parent._id));
    const recipients = parent.members.map((member) => member.userId).filter((id) => id !== userId);
    const copy = await MessageModel.create({
      messageId: `${original.messageId}:p`.slice(0, 64),
      messagesArrayID,
      type: original.type,
      text: original.text,
      senderId: userId,
      receiverId: recipients,
      status: 'sent',
      media: original.media,
      transcription: original.transcription,
      fromTeam: { groupId: String(team._id), name: team.name },
    });
    await ConversationModel.updateOne(
      { messagesArrayID },
      {
        $setOnInsert: { messagesArrayID, participants: [userId, ...recipients].sort() },
        $set: { lastMessageId: copy.messageId, lastMessageAt: new Date() },
        $inc: Object.fromEntries(recipients.map((id) => [`unread.${id}`, 1])),
      },
      { upsert: true },
    );
    broadcastMessage(copy);
    void notifyConversation(messagesArrayID, [userId, ...recipients]);
    for (const id of recipients) void pushNewMessage(userId, id, copy, parent.name);
  } catch (error) {
    logger.error(`Could not announce ${original.messageId} to the parent group`, error);
  }
}

async function transcribeVoiceNote(message: MessageDoc): Promise<void> {
  if (!message.media) return;
  try {
    const audio = await readFile(message.media.path);
    const result = await transcribeAudio(audio, path.basename(message.media.path), message.media.mimeType);
    message.transcription = { status: 'done', text: result.text, language: result.language };
  } catch (error) {
    logger.error(`Transcription failed for message ${message.messageId}`, error);
    message.transcription = { status: 'failed', text: '', language: null };
  }
  await message.save();
  broadcastMessage(message);
  // Every voice note is translated for its listeners, so they can always read it in their language.
  if (message.transcription?.status === 'done') for (const id of message.receiverId) void autoTranslateFor(message, id, true);
}

/** Translates up-front for recipients who switched auto-translate on. */
async function autoTranslateFor(message: MessageDoc, recipientId: string, always = false): Promise<void> {
  if (!aiConfigured()) return;
  try {
    const recipient = await UserModel.findById(recipientId);
    if (!recipient || (!always && !recipient.autoTranslate)) return;
    await translateMessage(recipientId, message.messageId, recipient.translationLanguage);
  } catch (error) {
    logger.warn(`Auto-translate skipped for ${message.messageId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function sourceTextOf(message: MessageDoc): string {
  return message.type === 'voice' ? message.transcription?.text ?? '' : message.text;
}

function readTranslation(message: MessageDoc, language: string): { text: string; audioUrl: string | null } | null {
  const entry = (message.translations ?? {})[language];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const { text, audioUrl } = entry as { text?: unknown; audioUrl?: unknown };
  return typeof text === 'string' ? { text, audioUrl: typeof audioUrl === 'string' ? audioUrl : null } : null;
}

async function resolveTargetLanguage(userId: string, requested?: string): Promise<string> {
  const language = requested ?? (await UserModel.findById(userId))?.translationLanguage ?? 'en';
  if (!isSupportedLanguage(language)) throw badRequest('VALIDATION_ERROR', 'Unsupported translation language.');
  return language;
}

/** Translates a text message or a voice-note transcript. Results are cached on the message. */
export async function translateMessage(userId: string, messageId: string, requested?: string): Promise<Message> {
  // Anyone in the chat can translate any message into any language, their own voice notes included.
  const message = await findOwnedMessage(messageId, userId);
  const language = await resolveTargetLanguage(userId, requested);
  if (readTranslation(message, language)) return toMessageDto(message);

  if (message.type === 'voice' && message.transcription?.status === 'pending') {
    throw new AppError(409, 'AI_FAILED', 'This voice note is still being transcribed. Try again in a moment.');
  }
  const source = sourceTextOf(message).trim();
  if (!source) throw badRequest('VALIDATION_ERROR', 'There is no text to translate in this message.');

  const text = await withCredits(userId, 'translate', () => translateText(source, language));
  await MessageModel.updateOne({ _id: message._id }, { $set: { [`translations.${language}`]: { text, audioUrl: null } } });
  const updated = await MessageModel.findById(message._id);
  if (!updated) throw notFound('MESSAGE_NOT_FOUND', 'Message not found.');
  return broadcastMessage(updated);
}

/** Produces spoken audio of a message's translation ("Hear this message"). */
export async function speakMessage(userId: string, messageId: string, requested?: string): Promise<Message> {
  const language = await resolveTargetLanguage(userId, requested);
  await translateMessage(userId, messageId, language);
  const message = await findOwnedMessage(messageId, userId);
  const translation = readTranslation(message, language);
  if (!translation) throw notFound('MESSAGE_NOT_FOUND', 'Translation not found.');
  // Each person picks who reads to them: Aunty Sabi or Uncle Sabi. Both versions are kept.
  const voice = (await UserModel.findById(userId).select('readAloudVoice').lean())?.readAloudVoice === 'uncle' ? 'uncle' : 'aunty';
  const entry = (message.translations ?? {})[language] as { voices?: Record<string, unknown> } | undefined;
  if (typeof entry?.voices?.[voice] === 'string') return toMessageDto(message);

  const audio = await synthesizeSpeech(translation.text, voice);
  const stored = await saveFile(`speech/${message.messagesArrayID}/${message.messageId}-${language}-${voice}.mp3`, audio, 'audio/mpeg');
  await MessageModel.updateOne({ _id: message._id }, { $set: { [`translations.${language}.voices.${voice}`]: stored.url } });
  const updated = await MessageModel.findById(message._id);
  if (!updated) throw notFound('MESSAGE_NOT_FOUND', 'Message not found.');
  return broadcastMessage(updated);
}

export async function editMessage(userId: string, messageId: string, text: string): Promise<Message> {
  const message = await findOwnedMessage(messageId, userId);
  if (message.senderId !== userId) throw forbidden('You can only edit your own messages.');
  if (message.type !== 'text' || message.deleteTrue) throw badRequest('VALIDATION_ERROR', 'This message cannot be edited.');
  message.text = text.trim();
  message.editingTrue = true;
  message.translations = {}; // Cached translations describe the old text.
  message.markModified('translations');
  await message.save();
  const dto = broadcastMessage(message);
  void notifyConversation(message.messagesArrayID, participantsOf(message));
  return dto;
}

export async function deleteMessage(userId: string, messageId: string): Promise<void> {
  const message = await findOwnedMessage(messageId, userId);
  if (message.senderId !== userId) throw forbidden('You can only delete your own messages.');
  message.deleteTrue = true;
  message.deletedAt = new Date();
  message.keptText = message.text || null;
  message.deletedText = message.type === 'text' && !message.callLog && !message.credits && !message.profileCard && !message.contactCard && !message.gameInvite ? message.text : null;
  message.text = '';
  message.reactions = [];
  message.translations = {};
  message.markModified('translations');
  await message.save();
  emitToUsers(participantsOf(message), 'messageDeleted', {
    messageId: message.messageId,
    messagesArrayID: message.messagesArrayID,
  });
  // Everyone keeps a "This message was deleted" line where it was.
  broadcastMessage(message);
  void notifyConversation(message.messagesArrayID, participantsOf(message));
}

/** Hands a deleted message's words back to its sender, within an hour, to edit and resend. Once only. */
export async function recallMessage(userId: string, messageId: string): Promise<{ text: string }> {
  const message = await findOwnedMessage(messageId, userId);
  if (message.senderId !== userId) throw forbidden('You can only take back your own messages.');
  const expired = !message.deletedAt || Date.now() - message.deletedAt.getTime() > RECALL_WINDOW_MS;
  if (!message.deleteTrue || !message.deletedText || expired) throw badRequest('RECALL_EXPIRED', 'This message can no longer be taken back.');
  const text = message.deletedText;
  message.deletedText = null;
  await message.save();
  broadcastMessage(message);
  return { text };
}

export async function reactToMessage(userId: string, messageId: string, reaction: string | null): Promise<Message> {
  const message = await findOwnedMessage(messageId, userId);
  if (message.deleteTrue) throw badRequest('VALIDATION_ERROR', 'This message was deleted.');
  const previous = message.reactions.find((entry) => entry.reactorId === userId);
  const others = message.reactions.filter((entry) => entry.reactorId !== userId);
  // Choosing the same emoji again removes it.
  const next = reaction && previous?.reaction !== reaction ? [...others, { reactorId: userId, reaction }] : others;
  message.set('reactions', next);
  message.reactionTrue = next.length > 0;
  await message.save();
  return broadcastMessage(message);
}

async function updateStatus(
  filter: Record<string, unknown>,
  status: 'delivered' | 'read',
  recipientId: string,
): Promise<void> {
  const at = new Date();
  const pending = await MessageModel.find(filter).select('messageId messagesArrayID senderId');
  if (pending.length === 0) return;
  const ids = pending.map((message) => message._id);
  await MessageModel.updateMany({ _id: { $in: ids } }, status === 'read' ? { status, readAt: at } : { status, deliveredAt: at });
  // Read straight away: it was delivered at the same moment. Otherwise keep the earlier delivery time.
  if (status === 'read') await MessageModel.updateMany({ _id: { $in: ids }, deliveredAt: null }, { deliveredAt: at });
  const grouped = new Map<string, { senderId: string; payload: MessageStatusPayload }>();
  for (const message of pending) {
    const key = `${message.senderId}:${message.messagesArrayID}`;
    const entry = grouped.get(key) ?? {
      senderId: message.senderId,
      payload: { messagesArrayID: message.messagesArrayID, messageIds: [], status, at: at.toISOString() },
    };
    entry.payload.messageIds.push(message.messageId);
    grouped.set(key, entry);
  }
  for (const { senderId, payload } of grouped.values()) {
    // The sender sees ticks change; the reader's other devices clear their badges.
    emitToUsers([senderId, recipientId], 'messageStatus', payload);
  }
}

/** Marks everything waiting for a user as delivered (called when they connect). */
export async function markAllDelivered(userId: string): Promise<void> {
  await updateStatus({ receiverId: userId, status: 'sent' }, 'delivered', userId);
}

export async function markDelivered(userId: string, messageIds: string[]): Promise<void> {
  await updateStatus({ receiverId: userId, status: 'sent', messageId: { $in: messageIds } }, 'delivered', userId);
}

export async function markRead(userId: string, groupId: string): Promise<void> {
  const { messagesArrayID } = await resolveConversation(groupId, userId);
  // Read receipts off: the badge clears, but senders keep seeing "delivered".
  const reader = await UserModel.findById(userId).select('readReceipts').lean();
  if (reader?.readReceipts !== false) await updateStatus({ messagesArrayID, receiverId: userId, status: { $in: ['sent', 'delivered'] } }, 'read', userId);
  const result = await ConversationModel.updateOne(
    { messagesArrayID, [`unread.${userId}`]: { $gt: 0 } },
    { $set: { [`unread.${userId}`]: 0 } },
  );
  if (result.modifiedCount > 0) void notifyConversation(messagesArrayID, [userId]);
}

/** How long a fully opened view-once file stays in storage, so a video that is playing can finish. */
const VIEW_ONCE_LINGER_MS = 10 * 60_000;

/** Hands a receiver the file of a view-once photo or video, once. */
export async function openViewOnce(userId: string, messagesArrayID: string, messageId: string): Promise<{ url: string; mimeType: string }> {
  await resolveConversation(messagesArrayID, userId);
  const message = await MessageModel.findOne({ messagesArrayID, messageId });
  if (!message || message.deleteTrue || !message.viewOnce || !message.media?.url) {
    throw notFound('MESSAGE_NOT_FOUND', 'This message is no longer available.');
  }
  if (!message.receiverId.includes(userId)) throw forbidden('Only the people it was sent to can open this.');
  // Atomic, so two phones of the same person cannot both open it.
  const claimed = await MessageModel.updateOne({ _id: message._id, openedBy: { $ne: userId } }, { $addToSet: { openedBy: userId } });
  if (claimed.modifiedCount === 0) throw badRequest('ALREADY_OPENED', 'You have already opened this.');
  const media = { url: message.media.url, mimeType: message.media.mimeType };
  emitToUsers([message.senderId, userId], 'messageOpened', { messagesArrayID, messageId, userId });

  // Everyone has seen it: delete the file shortly after.
  const opened = new Set([...message.openedBy, userId]);
  if (message.receiverId.every((id) => opened.has(id))) {
    const paths = [message.media.path, message.media.posterPath].filter((path): path is string => Boolean(path));
    setTimeout(() => {
      void (async () => {
        for (const path of paths) await removeFile(path).catch(() => undefined);
        await MessageModel.updateOne({ _id: message._id }, { $set: { 'media.url': '', 'media.path': '', 'media.posterUrl': null, 'media.posterPath': null } });
      })().catch((error: unknown) => logger.error('View-once cleanup failed', error));
    }, VIEW_ONCE_LINGER_MS);
  }
  return media;
}

export const isObjectId = (value: string): boolean => Types.ObjectId.isValid(value) && OBJECT_ID.test(value);

/**
 * Posts the chat card for a transfer the sender just made, in their chat with the receiver.
 * Each transfer gets at most one card; a retry with the same message id returns the same card.
 */
export async function postTransferCard(userId: string, transferId: string, messageId: string): Promise<Message | null> {
  const transfer = await CreditTransferModel.findOneAndUpdate(
    { _id: transferId, fromUserId: userId, $or: [{ messageId: null }, { messageId }] },
    { $set: { messageId } },
    { returnDocument: 'after' },
  );
  if (!transfer) return null;
  return sendMessage(
    userId,
    { groupId: conversationIdFor(userId, transfer.toUserId), messageId, type: 'text', message: `${transfer.amount} CWC` },
    { credits: { transferId, amount: transfer.amount } },
  );
}

/** Posts one card in the group for coins sent to several members; each transfer gets at most one card. */
export async function postGroupTransferCard(userId: string, groupId: string, transferIds: string[], messageId: string): Promise<Message | null> {
  const claimed = await CreditTransferModel.updateMany(
    { _id: { $in: transferIds }, fromUserId: userId, $or: [{ messageId: null }, { messageId }] },
    { $set: { messageId } },
  );
  if (claimed.matchedCount !== transferIds.length) return null;
  const transfers = await CreditTransferModel.find({ _id: { $in: transferIds } });
  const users = await UserModel.find({ _id: { $in: transfers.map((transfer) => transfer.toUserId) } }).select('username');
  const nameOf = new Map(users.map((user) => [String(user._id), user.username ?? '']));
  const first = transfers[0];
  if (!first) return null;
  return sendMessage(
    userId,
    { groupId: groupChatId(groupId), messageId, type: 'text', message: `${first.amount} CWC` },
    { credits: { transferId: String(first._id), amount: first.amount, recipients: transfers.map((transfer) => ({ userId: transfer.toUserId, name: nameOf.get(transfer.toUserId) ?? '' })) } },
  );
}

/** Turns a chat's message notifications off until `until`, or back on with null. */
export async function muteChat(userId: string, chatId: string, until: Date | null): Promise<UserDoc> {
  const { messagesArrayID } = await resolveConversation(chatId, userId);
  const user = await UserModel.findById(userId);
  if (!user) throw notFound('USER_NOT_FOUND', 'Account not found.');
  if (until && until.getTime() > Date.now()) user.mutedChats.set(messagesArrayID, until);
  else user.mutedChats.delete(messagesArrayID);
  await user.save();
  return user;
}

/** Deletes a chat for me only: it leaves my list and its messages so far are hidden from me. */
/** Takes a chat off my list but keeps every message; a new message or opening it brings it back. */
export async function hideChatForMe(userId: string, chatId: string): Promise<UserDoc> {
  const { messagesArrayID } = await resolveConversation(chatId, userId);
  const user = await UserModel.findById(userId);
  if (!user) throw notFound('USER_NOT_FOUND', 'Account not found.');
  user.hiddenChats.set(messagesArrayID, new Date());
  user.pinnedChats = user.pinnedChats.filter((id) => id !== messagesArrayID);
  await user.save();
  await ConversationModel.updateOne({ messagesArrayID }, { $set: { [`unread.${userId}`]: 0 } });
  return user;
}

export async function clearChatForMe(userId: string, chatId: string): Promise<UserDoc> {
  const { messagesArrayID } = await resolveConversation(chatId, userId);
  const user = await UserModel.findById(userId);
  if (!user) throw notFound('USER_NOT_FOUND', 'Account not found.');
  user.clearedChats.set(messagesArrayID, new Date());
  user.pinnedChats = user.pinnedChats.filter((id) => id !== messagesArrayID);
  user.favouriteChats = user.favouriteChats.filter((id) => id !== messagesArrayID);
  user.archivedChats = (user.archivedChats ?? []).filter((id) => id !== messagesArrayID);
  await user.save();
  await ConversationModel.updateOne({ messagesArrayID }, { $set: { [`unread.${userId}`]: 0 } });
  return user;
}

const lastCaptureAlert = new Map<string, number>();
const CAPTURE_ALERT_GAP_MS = 10_000;

/**
 * Someone in a chat tried to screenshot or record it (the app blocks the picture itself). Tells the
 * other people there: live on their screen and, if the app is not open, by push. Repeats from the
 * same person in the same chat are dropped for a few seconds, so a burst gives one alert.
 */
export async function reportCaptureAttempt(userId: string, chatId: string, kind: 'screenshot' | 'recording'): Promise<{ groupId: string; recipients: string[]; name: string } | null> {
  const { messagesArrayID, recipients } = await resolveConversation(chatId, userId);
  const key = `${userId}:${messagesArrayID}:${kind}`;
  const now = Date.now();
  if (now - (lastCaptureAlert.get(key) ?? 0) < CAPTURE_ALERT_GAP_MS) return null;
  lastCaptureAlert.set(key, now);
  if (lastCaptureAlert.size > 5000) lastCaptureAlert.clear();
  const me = await UserModel.findById(userId).select('username phoneNumber');
  const name = me?.username || me?.phoneNumber || 'ChatWazobia';
  const others = recipients.filter((id) => id !== userId);
  await Promise.all(
    others.map(async (recipientId) => {
      const recipient = await UserModel.findById(recipientId).select('hiddenChats').lean();
      // A hidden chat gives nothing away, not even who tried.
      const hidden = Boolean((recipient?.hiddenChats as Record<string, Date> | undefined)?.[messagesArrayID]);
      await pushToUser(recipientId, (language) =>
        hidden
          ? { title: 'ChatWazobia', body: pushText(language, 'newMessage'), data: { kind: 'announcement', route: '/chats/hidden' }, channelId: 'messages' }
          : {
              title: 'ChatWazobia',
              body: pushText(language, kind === 'recording' ? 'captureRecording' : 'captureScreenshot', name),
              data: { kind: 'message', groupId: messagesArrayID },
              channelId: 'messages',
            },
      );
    }),
  );
  // A notice in the chat itself, from the person who tried, so everyone in it sees it there too.
  await sendMessage(userId, { groupId: messagesArrayID, messageId: crypto.randomUUID(), type: 'text', message: kind === 'recording' ? 'Tried to record this chat' : 'Tried to take a screenshot of this chat' }, { captureNotice: { kind } }).catch(
    (error: unknown) => logger.warn('capture notice not posted', { error: String(error) }),
  );
  return { groupId: messagesArrayID, recipients: others, name };
}

/**
 * Someone changed their profile photo: every contact card and profile card shared for them shows
 * the new one. The newest cards are pushed to open chats straight away; older ones update on load.
 */
export async function refreshSharedCards(userId: string, profilePictureUrl: string | null): Promise<void> {
  const filter = { $or: [{ 'contactCard.userId': userId }, { 'profileCard.userId': userId }] };
  const recent = await MessageModel.find(filter).sort({ timestamp: -1 }).limit(100);
  await Promise.all([
    MessageModel.updateMany({ 'contactCard.userId': userId }, { $set: { 'contactCard.profilePictureUrl': profilePictureUrl } }),
    MessageModel.updateMany({ 'profileCard.userId': userId }, { $set: { 'profileCard.profilePictureUrl': profilePictureUrl } }),
  ]);
  for (const message of recent) {
    if (message.contactCard?.userId === userId) message.contactCard.profilePictureUrl = profilePictureUrl;
    if (message.profileCard?.userId === userId) message.profileCard.profilePictureUrl = profilePictureUrl;
    broadcastMessage(message);
  }
}
