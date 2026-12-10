import { Schema, model, type HydratedDocument } from 'mongoose';

export interface IPushToken {
  userId: string;
  /** Expo push token, e.g. ExponentPushToken[xxxx]. One device holds one token. */
  token: string;
  platform: 'ios' | 'android';
  createdAt: Date;
  updatedAt: Date;
}

export type PushTokenDoc = HydratedDocument<IPushToken>;

const pushTokenSchema = new Schema<IPushToken>(
  {
    userId: { type: String, required: true, index: true },
    token: { type: String, required: true, unique: true },
    platform: { type: String, enum: ['ios', 'android'], required: true },
  },
  { timestamps: true },
);

export const PushTokenModel = model<IPushToken>('PushToken', pushTokenSchema);
