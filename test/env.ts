/**
 * Test settings, applied before anything from src loads (import this first). Every value the app could
 * read from .env (a real database, real keys) is fixed here: dotenv never overrides a variable already set.
 */
import crypto from 'crypto';

const TEST_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  USE_MEMORY_DB: 'true',
  MONGO_URI: '',
  JWT_ACCESS_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
  JWT_REFRESH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
  OTP_SECRET: crypto.randomBytes(16).toString('hex'),
  OTP_DEV_EXPOSE: 'true',
  OTP_NO_LIMITS: 'true',
  OTP_RESEND_COOLDOWN_SECONDS: '0',
  SMS_PROVIDER: 'console',
  EMAIL_USER: '',
  EMAIL_PASS: '',
  DELETED_READER_EMAILS: 'reader@example.com',
  // A made-up key: only signs the test's own webhooks, never reaches Paystack.
  PAYSTACK_SECRET_KEY: 'sk_test_local_signing_only',
  TEST_OTP: '424242',
  OPENAI_API_KEY: '',
  B2_KEY_ID: '',
  B2_APPLICATION_KEY: '',
  B2_BUCKET_ID: '',
  B2_BUCKET_NAME: '',
};
Object.assign(process.env, TEST_ENV);
