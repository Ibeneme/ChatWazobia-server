import { Schema, model } from 'mongoose';

/** A pending change of phone number or email: codes went to the old and the new one. */
export interface IContactChange {
  userId: string;
  kind: 'phone' | 'email';
  newValue: string;
  /** HMAC of the code sent to the current phone/email; null when there was none (first email). */
  oldCode: string | null;
  newCode: string;
  /** The code sent just before, to the same new phone/email: it keeps working after a resend. */
  previousNewCode: string | null;
  attempts: number;
  expiresAt: Date;
  sentAt: Date;
}

const contactChangeSchema = new Schema<IContactChange>({
  userId: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['phone', 'email'], required: true },
  newValue: { type: String, required: true },
  oldCode: { type: String, default: null },
  newCode: { type: String, required: true },
  previousNewCode: { type: String, default: null },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
  sentAt: { type: Date, default: Date.now },
});
contactChangeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ContactChangeModel = model<IContactChange>('ContactChange', contactChangeSchema);
