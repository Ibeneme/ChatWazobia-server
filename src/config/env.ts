import os from 'os';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const optional = z
  .string()
  .optional()
  .transform((value) => (value && value.trim() !== '' ? value.trim() : undefined));

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((value) => (value === undefined || value === '' ? fallback : value === 'true'));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(1008),
  MONGO_URI: optional,
  USE_MEMORY_DB: bool(false),
  JWT_ACCESS_TOKEN_SECRET: z.string().min(32, 'JWT_ACCESS_TOKEN_SECRET must be at least 32 characters'),
  JWT_REFRESH_TOKEN_SECRET: z.string().min(32, 'JWT_REFRESH_TOKEN_SECRET must be at least 32 characters'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(15 * 60),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(60 * 24 * 60 * 60),
  OTP_SECRET: z.string().min(16, 'OTP_SECRET must be at least 16 characters'),
  OTP_TTL_SECONDS: z.coerce.number().int().positive().default(10 * 60),
  OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().nonnegative().default(30),
  /** Seconds each online Ayo player has for a move. */
  AYO_TURN_SECONDS: z.coerce.number().int().min(5).max(300).default(40),
  /** Seconds an unanswered call rings before it counts as missed. */
  CALL_RING_SECONDS: z.coerce.number().int().min(3).max(120).default(45),
  /** Seconds a connected call waits for someone who lost their connection. */
  CALL_RECONNECT_GRACE_SECONDS: z.coerce.number().int().min(2).max(120).default(30),
  /** Returns the OTP in the API response. Never allowed in production. */
  OTP_DEV_EXPOSE: bool(false),
  /** Turns off OTP rate limits and cooldowns, for testing. Switch off before launch. */
  OTP_NO_LIMITS: bool(false),
  /** Test numbers (comma separated, +234...) that sign in with TEST_OTP and get no SMS, like app-review accounts. */
  TEST_PHONES: optional,
  /** The fixed 6-digit code for TEST_PHONES. Without it, test numbers behave like any other. */
  TEST_OTP: z.string().regex(/^\d{6}$/).optional(),
  DEFAULT_PHONE_REGION: z.string().length(2).default('NG'),
  CORS_ORIGINS: z.string().default('*'),
  PUBLIC_BASE_URL: optional,

  SMS_PROVIDER: z.enum(['console', 'twilio', 'termii']).default('console'),
  TWILIO_ACCOUNT_SID: optional,
  TWILIO_AUTH_TOKEN: optional,
  TWILIO_FROM: optional,
  TERMII_API_KEY: optional,
  TERMII_SENDER_ID: optional,

  OPENAI_API_KEY: optional,
  OPENAI_TEXT_MODEL: z.string().default('gpt-4o-mini'),
  OPENAI_TRANSCRIPTION_MODEL: z.string().default('gpt-4o-mini-transcribe'),
  OPENAI_TTS_MODEL: z.string().default('gpt-4o-mini-tts'),
  OPENAI_TTS_VOICE: z.string().default('alloy'),
  OPENAI_IMAGE_MODEL: z.string().default('gpt-image-2'),
  /** Aunty Sabi: a reasoning model with vision and web search. */
  OPENAI_ASSISTANT_MODEL: z.string().default('gpt-5.5'),
  OPENAI_ASSISTANT_REASONING: z.enum(['minimal', 'low', 'medium', 'high']).default('low'),
  /** Studio images a user may create per UTC day. */
  STUDIO_DAILY_IMAGE_LIMIT: z.coerce.number().int().positive().default(5),

  B2_KEY_ID: optional,
  B2_APPLICATION_KEY: optional,
  B2_BUCKET_ID: optional,
  B2_BUCKET_NAME: optional,

  TURN_URLS: optional,
  TURN_USERNAME: optional,
  TURN_CREDENTIAL: optional,
  /** Cloudflare Realtime TURN: relays calls when the two phones can't reach each other directly. */
  CLOUDFLARE_TURN_KEY_ID: optional,
  CLOUDFLARE_TURN_API_TOKEN: optional,
  /** Optional: only needed when Expo push security is switched on for the project. */
  EXPO_ACCESS_TOKEN: optional,

  EMAIL_USER: optional,
  EMAIL_PASS: optional,
  /** Sender shown on emails, e.g. "ChatWazobia AI" <noreply@chatwazobiaai.com>. */
  EMAIL_FROM: optional,
  JWT_SECRET: optional,
  ADMIN_REGISTRATION_KEY: optional,
  /** Comma-separated admin emails; defaults to the two in config/admins.ts. */
  ADMIN_EMAILS: optional,
  DELETED_READER_EMAILS: optional,
  /** Paystack secret key (sk_live_… or sk_test_…). Without it plans can't be bought. */
  PAYSTACK_SECRET_KEY: optional,
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`);
  console.error(`Invalid environment configuration:\n${issues.join('\n')}\nSee .env.example.`);
  process.exit(1);
}

const raw = parsed.data;

function lanAddress(): string {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return 'localhost';
}

const isProduction = raw.NODE_ENV === 'production';
const storageVariables = [raw.B2_KEY_ID, raw.B2_APPLICATION_KEY, raw.B2_BUCKET_ID, raw.B2_BUCKET_NAME];
const storageConfigured = storageVariables.every(Boolean);

const fatal: string[] = [];
if (isProduction) {
  if (!raw.MONGO_URI) fatal.push('MONGO_URI is required in production');
  if (raw.USE_MEMORY_DB) fatal.push('USE_MEMORY_DB cannot be used in production');
  if (raw.SMS_PROVIDER === 'console') fatal.push('SMS_PROVIDER must be twilio or termii in production');
  if (raw.OTP_DEV_EXPOSE) fatal.push('OTP_DEV_EXPOSE cannot be enabled in production');
  if (raw.OTP_NO_LIMITS) fatal.push('OTP_NO_LIMITS cannot be enabled in production');
  if (raw.CORS_ORIGINS === '*') fatal.push('CORS_ORIGINS must list explicit origins in production');
  if (!storageConfigured) fatal.push('B2_* storage variables are required in production');
}
if (!storageConfigured && storageVariables.some(Boolean)) {
  fatal.push('Backblaze B2 needs all of B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET_ID and B2_BUCKET_NAME');
}
if (raw.SMS_PROVIDER === 'twilio' && !(raw.TWILIO_ACCOUNT_SID && raw.TWILIO_AUTH_TOKEN && raw.TWILIO_FROM)) {
  fatal.push('SMS_PROVIDER=twilio needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM');
}
if (raw.SMS_PROVIDER === 'termii' && !(raw.TERMII_API_KEY && raw.TERMII_SENDER_ID)) {
  fatal.push('SMS_PROVIDER=termii needs TERMII_API_KEY and TERMII_SENDER_ID');
}
if (fatal.length > 0) {
  console.error(`Invalid environment configuration:\n${fatal.map((line) => `  - ${line}`).join('\n')}`);
  process.exit(1);
}

export const env = {
  ...raw,
  isProduction,
  storageConfigured,
  corsOrigins: raw.CORS_ORIGINS === '*' ? ('*' as const) : raw.CORS_ORIGINS.split(',').map((origin) => origin.trim()),
  publicBaseUrl: (raw.PUBLIC_BASE_URL ?? `http://${lanAddress()}:${raw.PORT}`).replace(/\/$/, ''),
};

export type Env = typeof env;
