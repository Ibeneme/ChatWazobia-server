import crypto from 'node:crypto';

import { env } from '../config/env';
import type { CreditPlan } from '../types/shared';
import { AppError } from '../utils/errors';
import { logger } from '../utils/logger';

/** Monthly prices in kobo (₦1 = 100 kobo). */
export const PLAN_PRICES_KOBO: Record<Exclude<CreditPlan, 'free'>, number> = { plus: 250_000, vip: 999_900 };
const PLAN_NAMES: Record<Exclude<CreditPlan, 'free'>, string> = { plus: 'ChatWazobia Plus (monthly)', vip: 'ChatWazobia VIP (monthly)' };

export type PaidPlan = keyof typeof PLAN_PRICES_KOBO;

/** The plan a payment of this many kobo buys, or null. Renewals carry no metadata, only the amount. */
export function planForAmount(kobo: number): PaidPlan | null {
  for (const [plan, price] of Object.entries(PLAN_PRICES_KOBO)) if (price === kobo) return plan as PaidPlan;
  return null;
}

export const billingConfigured = () => Boolean(env.PAYSTACK_SECRET_KEY);

function secret(): string {
  if (!env.PAYSTACK_SECRET_KEY) throw new AppError(503, 'BILLING_UNAVAILABLE', 'Payments are not switched on yet.');
  return env.PAYSTACK_SECRET_KEY;
}

/** True when Paystack really sent this webhook body (HMAC-SHA512 of the raw bytes with the secret key). */
export function validSignature(raw: Buffer, signature: string | undefined): boolean {
  if (!env.PAYSTACK_SECRET_KEY || !signature) return false;
  const expected = crypto.createHmac('sha512', env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
  const given = Buffer.from(signature, 'utf8');
  const want = Buffer.from(expected, 'utf8');
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const response = await fetch(`https://api.paystack.co${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret()}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  }).catch((error: unknown) => {
    logger.warn('Paystack could not be reached', error);
    throw new AppError(502, 'BILLING_FAILED', 'The payment service could not be reached. Try again.');
  });
  const json = (await response.json().catch(() => null)) as { status?: boolean; message?: string; data?: T } | null;
  if (!response.ok || !json?.status) {
    logger.warn(`Paystack ${method} ${path} failed: ${response.status} ${json?.message ?? ''}`);
    throw new AppError(502, 'BILLING_FAILED', 'The payment could not be started. Try again.');
  }
  return json.data as T;
}

/** Paystack plan codes, found by name or created once, then kept. */
const planCodes = new Map<PaidPlan, string>();
async function planCode(plan: PaidPlan): Promise<string> {
  const known = planCodes.get(plan);
  if (known) return known;
  const existing = await call<{ name: string; plan_code: string; amount: number; interval: string }[]>('GET', '/plan?perPage=100');
  const match = existing.find((item) => item.name === PLAN_NAMES[plan] && item.amount === PLAN_PRICES_KOBO[plan] && item.interval === 'monthly');
  const code =
    match?.plan_code ??
    (await call<{ plan_code: string }>('POST', '/plan', { name: PLAN_NAMES[plan], amount: PLAN_PRICES_KOBO[plan], interval: 'monthly', currency: 'NGN' })).plan_code;
  planCodes.set(plan, code);
  return code;
}

/** Starts a monthly subscription payment; the person pays on Paystack's own page. */
export async function startCheckout(input: { email: string; plan: PaidPlan; userId: string; callbackUrl: string }) {
  const data = await call<{ authorization_url: string; reference: string }>('POST', '/transaction/initialize', {
    email: input.email,
    amount: PLAN_PRICES_KOBO[input.plan],
    currency: 'NGN',
    plan: await planCode(input.plan),
    callback_url: input.callbackUrl,
    metadata: { userId: input.userId, plan: input.plan },
  });
  return { url: data.authorization_url, reference: data.reference };
}

export interface PaystackCharge {
  reference: string;
  status: string;
  amount: number;
  paid_at?: string | null;
  metadata?: { userId?: string; plan?: string } | string | null;
  customer?: { email?: string; customer_code?: string } | null;
}

export const verifyCharge = (reference: string) => call<PaystackCharge>('GET', `/transaction/verify/${encodeURIComponent(reference)}`);

/** Stops a subscription renewing; what was paid for stays until its end date. */
export async function stopSubscription(code: string, emailToken: string): Promise<void> {
  await call('POST', '/subscription/disable', { code, token: emailToken });
}
