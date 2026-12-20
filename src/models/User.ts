import { Schema, model, type HydratedDocument } from 'mongoose';
import { isAppAdmin } from '../config/admins';
import type { AppLanguage, User as UserDto } from '../types/shared';

export interface IUser {
  phoneNumber: string;
  username?: string;
  /** Unique @username, lowercase, without the @. */
  handle?: string | null;
  /** Optional, verified email. */
  email?: string | null;
  /** scrypt hash of the transfer PIN (salt:hash); never sent to apps. */
  transferPin?: string | null;
  pinFailures?: number;
  hasTransferPin?: boolean;
  pinLockedUntil?: Date | null;
  profilePictureUrl?: string | null;
  role: 'user' | 'admin';
  newUser: boolean;
  language: AppLanguage;
  translationLanguage: string;
  readReceipts: boolean;
  readAloudVoice: 'aunty' | 'uncle';
  /** Off means no promotional pushes (tips, game invites from the team). */
  promoPushes: boolean;
  autoTranslate: boolean;
  /** Chats kept at the top of my list, newest pin first. */
  pinnedChats: string[];
  /** Chats I starred, for the Favourites filter. */
  favouriteChats: string[];
  /** Chats moved out of my main list into Archived; they stay there until I unarchive them. */
  archivedChats: string[];
  /** People whose calls stay at the top of my call log. */
  pinnedCallPeers: string[];
  /** People starred in my call log, for its Favourites tab. */
  favouriteCallPeers: string[];
  /** People to reach at once in an emergency (user ids), in my order. */
  emergencyContacts: string[];
  /** Who may add me to a group straight away; others send me an invitation. */
  groupAdds: 'everyone' | 'contacts' | 'nobody';
  /** People nearby (same network) may find me in TapConnect while the app is open, without my opening it. */
  tapDiscoverable: boolean;
  /** Chats whose message notifications are off, until when. */
  mutedChats: Map<string, Date>;
  /** Chats I deleted for myself: messages up to this moment stay hidden for me. */
  clearedChats: Map<string, Date>;
  /** Chats I took off my list without deleting them; a newer message brings one back. */
  hiddenChats: Map<string, Date>;
  hasHiddenPhrase?: boolean;
  /** scrypt hash (salt:hash) of the phrase that opens hidden chats; never sent to apps. */
  hiddenPhrase?: string | null;
  hiddenPhraseFailures?: number;
  hiddenPhraseLockedUntil?: Date | null;
  lastSeen?: Date | null;
  /** Set when the account was deleted: what's left is a name, so others' chats still make sense. */
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type UserDoc = HydratedDocument<IUser>;

const userSchema = new Schema<IUser>(
  {
    phoneNumber: { type: String, required: true, unique: true, index: true },
    email: { type: String, default: undefined, lowercase: true, trim: true, unique: true, sparse: true },
    username: { type: String, trim: true, maxlength: 40 },
    transferPin: { type: String, default: null, select: false },
    pinFailures: { type: Number, default: 0 },
    hasTransferPin: { type: Boolean, default: false },
    pinLockedUntil: { type: Date, default: null },
    handle: { type: String, default: undefined, lowercase: true, trim: true, index: { unique: true, sparse: true } },
    profilePictureUrl: { type: String, default: null },
    deletedAt: { type: Date, default: null },
    role: { type: String, enum: ['user', 'admin'], default: 'user' },
    newUser: { type: Boolean, default: true },
    language: { type: String, enum: ['en', 'fr', 'es', 'de', 'yo', 'ig', 'ha', 'pcm'], default: 'en' },
    translationLanguage: { type: String, default: 'pcm' },
    autoTranslate: { type: Boolean, default: false },
    readReceipts: { type: Boolean, default: true },
    readAloudVoice: { type: String, enum: ['aunty', 'uncle'], default: 'aunty' },
    promoPushes: { type: Boolean, default: true },
    pinnedChats: { type: [String], default: [] },
    favouriteChats: { type: [String], default: [] },
    archivedChats: { type: [String], default: [] },
    pinnedCallPeers: { type: [String], default: [] },
    favouriteCallPeers: { type: [String], default: [] },
    emergencyContacts: { type: [String], default: [] },
    groupAdds: { type: String, enum: ['everyone', 'contacts', 'nobody'], default: 'everyone' },
    tapDiscoverable: { type: Boolean, default: true },
    mutedChats: { type: Map, of: Date, default: {} },
    clearedChats: { type: Map, of: Date, default: {} },
    hiddenChats: { type: Map, of: Date, default: {} },
    hiddenPhrase: { type: String, default: null, select: false },
    hiddenPhraseFailures: { type: Number, default: 0 },
    hiddenPhraseLockedUntil: { type: Date, default: null },
    hasHiddenPhrase: { type: Boolean, default: false },
    lastSeen: { type: Date, default: null },
  },
  { timestamps: true },
);

export const UserModel = model<IUser>('User', userSchema);

/** Mutes still running, as chat id → ISO time they end. */
function mutedUntil(muted: Map<string, Date> | Record<string, Date> | undefined): Record<string, string> {
  const entries = muted instanceof Map ? [...muted.entries()] : Object.entries(muted ?? {});
  const now = Date.now();
  return Object.fromEntries(entries.filter(([, until]) => new Date(until).getTime() > now).map(([id, until]) => [id, new Date(until).toISOString()]));
}

export function toUserDto(user: UserDoc | (IUser & { _id: unknown })): UserDto {
  const name = user.username ?? '';
  // Documents written by the previous server have no timestamps.
  const fallback = new Date(0).toISOString();
  return {
    _id: String(user._id),
    phoneNumber: user.phoneNumber,
    email: user.email ?? null,
    name,
    username: name,
    handle: user.handle ?? null,
    transferPinSet: Boolean(user.hasTransferPin),
    profilePictureUrl: user.profilePictureUrl ?? null,
    role: user.role ?? 'user',
    newUser: user.newUser ?? true,
    language: user.language ?? 'en',
    translationLanguage: user.translationLanguage ?? 'pcm',
    readReceipts: user.readReceipts ?? true,
    readAloudVoice: user.readAloudVoice === 'uncle' ? 'uncle' : 'aunty',
    promoPushes: user.promoPushes ?? true,
    isAdmin: isAppAdmin(user),
    autoTranslate: user.autoTranslate ?? false,
    pinnedChats: user.pinnedChats ?? [],
    favouriteChats: user.favouriteChats ?? [],
    archivedChats: user.archivedChats ?? [],
    pinnedCallPeers: user.pinnedCallPeers ?? [],
    hasHiddenPhrase: Boolean(user.hasHiddenPhrase),
    hiddenChatCount: user.hiddenChats ? (user.hiddenChats instanceof Map ? user.hiddenChats.size : Object.keys(user.hiddenChats).length) : 0,
    favouriteCallPeers: user.favouriteCallPeers ?? [],
    emergencyContacts: user.emergencyContacts ?? [],
    groupAdds: user.groupAdds ?? 'everyone',
    tapDiscoverable: user.tapDiscoverable ?? true,
    mutedChats: mutedUntil(user.mutedChats),
    lastSeen: user.lastSeen ? user.lastSeen.toISOString() : null,
    createdAt: user.createdAt ? user.createdAt.toISOString() : fallback,
    updatedAt: user.updatedAt ? user.updatedAt.toISOString() : fallback,
  };
}
