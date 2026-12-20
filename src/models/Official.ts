import { Schema, Types, model } from 'mongoose';

/** Settings for the official ChatWazobia AI chat: shown to everyone, or only to admins and testers. */
export interface IOfficialSettings {
  key: 'main';
  public: boolean;
  testers: Types.ObjectId[];
  updatedBy: Types.ObjectId | null;
}

const settingsSchema = new Schema<IOfficialSettings>(
  {
    key: { type: String, enum: ['main'], required: true, unique: true },
    public: { type: Boolean, default: false },
    testers: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

export const OfficialSettingsModel = model<IOfficialSettings>('OfficialSettings', settingsSchema);

/** A message from ChatWazobia AI. Nobody can reply. */
export interface IOfficialMessage {
  text: string;
  sentBy: Types.ObjectId;
  createdAt: Date;
}

const messageSchema = new Schema<IOfficialMessage>(
  {
    text: { type: String, required: true, maxlength: 2000 },
    sentBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
messageSchema.index({ createdAt: -1 });

export const OfficialMessageModel = model<IOfficialMessage>('OfficialMessage', messageSchema);

/** When each person last opened the official chat (for its unread count). */
export interface IOfficialSeen {
  userId: Types.ObjectId;
  seenAt: Date;
}

const seenSchema = new Schema<IOfficialSeen>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  seenAt: { type: Date, required: true },
});

export const OfficialSeenModel = model<IOfficialSeen>('OfficialSeen', seenSchema);
