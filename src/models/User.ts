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
  lastSeen?: Date | null;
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
    role: { type: String, enum: ['user', 'admin'], default: 'user' },
    newUser: { type: Boolean, default: true },
    language: { type: String, enum: ['en', 'fr', 'es', 'de', 'yo', 'ig', 'ha', 'pcm'], default: 'en' },
    translationLanguage: { type: String, default: 'pcm' },
    autoTranslate: { type: Boolean, default: false },
    readReceipts: { type: Boolean, default: true },
    readAloudVoice: { type: String, enum: ['aunty', 'uncle'], default: 'aunty' },
    promoPushes: { type: Boolean, default: true },
    lastSeen: { type: Date, default: null },
  },
  { timestamps: true },
);

export const UserModel = model<IUser>('User', userSchema);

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
    lastSeen: user.lastSeen ? user.lastSeen.toISOString() : null,
    createdAt: user.createdAt ? user.createdAt.toISOString() : fallback,
    updatedAt: user.updatedAt ? user.updatedAt.toISOString() : fallback,
  };
}
