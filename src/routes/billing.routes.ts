import express, { Router, type Request } from 'express';
import { z } from 'zod';

import { authenticate, userIdOf } from '../middleware/auth';
import { parseBody } from '../middleware/validate';
import { CreditAccountModel } from '../models/CreditAccount';
import { UserModel } from '../models/User';
import { activatePlan, getCredits, markNotRenewing, rememberSubscription } from '../services/credits';
import { planForAmount, startCheckout, stopSubscription, validSignature, verifyCharge, type PaystackCharge } from '../services/paystack';
import { badRequest, forbidden, notFound } from '../utils/errors';
import { logger } from '../utils/logger';
import { asyncHandler, sendSuccess } from '../utils/response';

/** Where Paystack sends people after paying. The app watches for this address and closes the page. */
export const RETURN_PATH = '/api/billing/return';

const publicBase = (req: Request) => `${req.protocol}://${req.get('host')}`;

const metadataOf = (charge: PaystackCharge): { userId?: string; plan?: string } => {
  if (!charge.metadata) return {};
  if (typeof charge.metadata === 'string') {
    try {
      return JSON.parse(charge.metadata) as { userId?: string; plan?: string };
    } catch {
      return {};
    }
  }
  return charge.metadata;
};

/** Turns a successful charge into plan time. Renewals have no metadata: the customer code finds the account. */
async function applyCharge(charge: PaystackCharge, expectedUserId?: string) {
  if (charge.status !== 'success') return null;
  const plan = planForAmount(charge.amount);
  if (!plan) {
    logger.warn(`Paystack charge ${charge.reference} of ${charge.amount} kobo matches no plan`);
    return null;
  }
  const meta = metadataOf(charge);
  const customer = charge.customer?.customer_code ?? null;
  let userId = meta.userId;
  if (!userId && customer) userId = (await CreditAccountModel.findOne({ paystackCustomer: customer }).select('userId').lean())?.userId;
  if (!userId) return null;
  if (expectedUserId && userId !== expectedUserId) throw forbidden('This payment belongs to another account.');
  return activatePlan({ userId, plan, reference: charge.reference, amountKobo: charge.amount, paidAt: charge.paid_at ? new Date(charge.paid_at) : new Date(), customer });
}

/** Paystack calls this for every payment and subscription change. Mounted before the JSON parser: the signature covers the raw bytes. */
export const paystackWebhook = [
  express.raw({ type: '*/*', limit: '1mb' }),
  asyncHandler(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (!validSignature(raw, req.get('x-paystack-signature'))) {
      res.status(401).end();
      return;
    }
    const event = JSON.parse(raw.toString('utf8')) as { event: string; data: Record<string, unknown> };
    const data = event.data as unknown as PaystackCharge & {
      subscription_code?: string;
      email_token?: string;
      customer?: { customer_code?: string };
    };
    if (event.event === 'charge.success') await applyCharge(data);
    else if (event.event === 'subscription.create' && data.customer?.customer_code && data.subscription_code && data.email_token) {
      await rememberSubscription(data.customer.customer_code, data.subscription_code, data.email_token);
    } else if ((event.event === 'subscription.not_renew' || event.event === 'subscription.disable') && data.customer?.customer_code) {
      await markNotRenewing({ customer: data.customer.customer_code });
    }
    res.status(200).end();
  }),
];

const router = Router();

/** The page after paying, for anyone whose browser landed here instead of the app. */
router.get(RETURN_PATH.replace('/api/billing', ''), (_req, res) => {
  res
    .type('html')
    .send(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="background:#000;color:#fff;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center"><div><h2>Payment received</h2><p>Go back to ChatWazobia: your plan is switched on in a moment.</p></div></body>',
    );
});

router.use(authenticate);

router.post(
  '/checkout',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const { plan } = parseBody(req, z.object({ plan: z.enum(['plus', 'vip']) }));
    const user = await UserModel.findById(userId).select('email');
    if (!user) throw notFound('USER_NOT_FOUND', 'User not found');
    // Paystack needs an email for the receipt; people without one get a private address of their own.
    const email = user.email || `${userId}@pay.chatwazobiaai.com`;
    const checkout = await startCheckout({ email, plan, userId, callbackUrl: `${publicBase(req)}${RETURN_PATH}` });
    sendSuccess(res, 'Checkout started', { ...checkout, returnUrl: `${publicBase(req)}${RETURN_PATH}` });
  }),
);

/** The app checks its payment as soon as the page closes, so the plan never waits on the webhook. */
router.post(
  '/verify',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const { reference } = parseBody(req, z.object({ reference: z.string().trim().min(1).max(100) }));
    const charge = await verifyCharge(reference);
    if (charge.status !== 'success') throw badRequest('BILLING_FAILED', 'The payment did not go through.');
    await applyCharge(charge, userId);
    sendSuccess(res, 'Payment checked', { credits: await getCredits(userId) });
  }),
);

/** Stops renewal. The plan stays until the date already paid for. */
router.post(
  '/cancel',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const account = await CreditAccountModel.findOne({ userId });
    if (!account || account.plan === 'free') throw badRequest('VALIDATION_ERROR', 'You are not on a paid plan.');
    if (account.subscriptionCode && account.emailToken) await stopSubscription(account.subscriptionCode, account.emailToken);
    await markNotRenewing({ userId });
    sendSuccess(res, 'Renewal stopped', { credits: await getCredits(userId) });
  }),
);

export default router;
