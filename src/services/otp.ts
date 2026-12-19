import crypto from 'crypto';
import { env } from '../config/env';
import { OtpModel } from '../models/Otp';
import { badRequest, tooMany } from '../utils/errors';
import { sendSms } from './sms';

const MAX_SENDS_PER_WINDOW = 5;
const SEND_WINDOW_MS = 60 * 60 * 1000;
const MAX_VERIFY_ATTEMPTS = 5;

const hashOtp = (phoneNumber: string, code: string) =>
  crypto.createHmac('sha256', env.OTP_SECRET).update(`${phoneNumber}:${code}`).digest('hex');

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

const testPhones = new Set((env.TEST_PHONES ?? '').split(',').map((phone) => phone.trim()).filter(Boolean));

/** A test account: it signs in with the fixed TEST_OTP and is sent no SMS. */
export const isTestPhone = (phoneNumber: string) => Boolean(env.TEST_OTP) && testPhones.has(phoneNumber);

/** Creates and sends a 6 digit code. Returns the code only so dev mode can expose it. */
export async function generateAndSendOtp(phoneNumber: string): Promise<string> {
  const now = Date.now();
  const testAccount = isTestPhone(phoneNumber);
  const existing = await OtpModel.findOne({ phoneNumber });
  let count = 1;
  let windowStartedAt = new Date(now);

  if (existing && !env.OTP_NO_LIMITS && !testAccount) {
    const sinceLast = now - existing.lastSentAt.getTime();
    if (sinceLast < env.OTP_RESEND_COOLDOWN_SECONDS * 1000) {
      const wait = Math.ceil((env.OTP_RESEND_COOLDOWN_SECONDS * 1000 - sinceLast) / 1000);
      throw tooMany('OTP_COOLDOWN', `Please wait ${wait} seconds before requesting another code.`);
    }
    if (now - existing.windowStartedAt.getTime() < SEND_WINDOW_MS) {
      if (existing.count >= MAX_SENDS_PER_WINDOW) {
        throw tooMany('OTP_TOO_MANY_ATTEMPTS', 'Too many codes requested. Please try again later.');
      }
      count = existing.count + 1;
      windowStartedAt = existing.windowStartedAt;
    }
  }

  const code = testAccount ? env.TEST_OTP! : crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  await OtpModel.findOneAndUpdate(
    { phoneNumber },
    {
      otp: hashOtp(phoneNumber, code),
      expiresAt: new Date(now + env.OTP_TTL_SECONDS * 1000),
      count,
      windowStartedAt,
      lastSentAt: new Date(now),
      attempts: 0,
    },
    { upsert: true, setDefaultsOnInsert: true },
  );

  if (!testAccount) await sendSms(phoneNumber, `Your Chat WaZoBia AI verification code is ${code}. It expires in ${Math.round(env.OTP_TTL_SECONDS / 60)} minutes.`);
  return code;
}

export async function verifyOtp(phoneNumber: string, code: string): Promise<void> {
  const existing = await OtpModel.findOne({ phoneNumber });
  if (!existing) throw badRequest('OTP_EXPIRED', 'No verification code found. Please request a new one.');
  if (Date.now() > existing.expiresAt.getTime()) throw badRequest('OTP_EXPIRED', 'This code has expired. Please request a new one.');
  if (existing.attempts >= MAX_VERIFY_ATTEMPTS && !env.OTP_NO_LIMITS) {
    throw tooMany('OTP_TOO_MANY_ATTEMPTS', 'Too many incorrect attempts. Please request a new code.');
  }
  if (!safeEqual(existing.otp, hashOtp(phoneNumber, code))) {
    await OtpModel.updateOne({ phoneNumber }, { $inc: { attempts: 1 } });
    throw badRequest('OTP_INVALID', 'The code you entered is incorrect.');
  }
  await OtpModel.deleteOne({ phoneNumber });
}
