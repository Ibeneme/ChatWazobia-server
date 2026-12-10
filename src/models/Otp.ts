import { Schema, model } from 'mongoose';

export interface IOtp {
  phoneNumber: string;
  /** HMAC-SHA256 of the code; the plain code is never stored. */
  otp: string;
  expiresAt: Date;
  /** Codes sent inside the current window. */
  count: number;
  windowStartedAt: Date;
  lastSentAt: Date;
  /** Failed verification attempts against the current code. */
  attempts: number;
}

const otpSchema = new Schema<IOtp>({
  phoneNumber: { type: String, required: true, unique: true },
  otp: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  count: { type: Number, default: 0 },
  windowStartedAt: { type: Date, default: Date.now },
  lastSentAt: { type: Date, default: Date.now },
  attempts: { type: Number, default: 0 },
});

export const OtpModel = model<IOtp>('OTP', otpSchema);
