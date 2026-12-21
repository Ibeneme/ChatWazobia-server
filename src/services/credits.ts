import mongoose from 'mongoose';

import { PaymentModel } from '../models/Payment';
import { billingConfigured } from './paystack';
import { CreditAccountModel, type CreditAccountDoc } from '../models/CreditAccount';
import { CreditTransferModel, type CreditTransferDoc } from '../models/CreditTransfer';
import { UserModel } from '../models/User';
import { emitToUser } from '../socket/hub';
import { assertNotBlocked } from './moderation';
import type { CreditAction, CreditBalance, CreditPlan, CreditTransfer } from '../types/shared';
import { AppError, badRequest, notFound } from '../utils/errors';
import { logger } from '../utils/logger';

/**
 * Credits each plan gets every day; null means unlimited. VIP is sold as unlimited with fair use:
 * 2,500 a day is far more than a person uses, and stops one account running up a huge AI bill.
 */
export const DAILY_CREDITS: Record<CreditPlan, number | null> = { free: 50, plus: 250, vip: 2500 };
/** Paid time runs a calendar month, plus two days for a renewal to come through. */
const GRACE_MS = 2 * 24 * 60 * 60 * 1000;

/** What each paid feature costs. */
export const CREDIT_COSTS: Record<CreditAction, number> = { translate: 1, captions: 5, assistant: 2, studio: 10 };

/** West Africa Time is UTC+1 all year (no daylight saving). */
const WAT_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Today's Lagos date and the moment of the next refill (00:00 WAT). */
export function watDay(now = Date.now()): { day: string; resetsAt: Date } {
  const shifted = now + WAT_OFFSET_MS;
  const midnight = Math.floor(shifted / DAY_MS) * DAY_MS;
  return { day: new Date(midnight).toISOString().slice(0, 10), resetsAt: new Date(midnight + DAY_MS - WAT_OFFSET_MS) };
}

const allowanceOf = (plan: CreditPlan) => DAILY_CREDITS[plan] ?? 0;

/** Most CWC one person can send per Lagos day, so free daily credits cannot be farmed through other accounts. */
export const DAILY_SEND_LIMIT = 200;

/** Coins move in hundredths (0.01 CWC). Every stored balance is rounded to that. */
export const round2 = (value: number) => Math.round(value * 100) / 100;
export const isCoinAmount = (value: number) => Number.isFinite(value) && value >= 0.01 && Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
/** A pipeline step that sets `field` to its value plus `delta`, rounded to 0.01. */
const addRounded = (field: string, delta: number) => ({ [field]: { $round: [{ $add: ['$' + field, delta] }, 2] } });

type AccountLike = { plan: CreditPlan; balance: number; coins?: number; sentDay?: string; sentToday?: number; planUntil?: Date | null; renewing?: boolean };

const sentTodayOf = (account: AccountLike) => (account.sentDay === watDay().day ? (account.sentToday ?? 0) : 0);

/** What can be sent now: today's credits (not on unlimited plans) plus coins, within today's limit. */
function shareableOf(account: AccountLike): number {
  const own = (DAILY_CREDITS[account.plan] === null ? 0 : account.balance) + (account.coins ?? 0);
  return round2(Math.max(0, Math.min(own, DAILY_SEND_LIMIT - sentTodayOf(account))));
}

function toBalance(account: AccountLike): CreditBalance {
  const unlimited = DAILY_CREDITS[account.plan] === null;
  return {
    plan: account.plan,
    balance: unlimited ? null : round2(account.balance),
    allowance: DAILY_CREDITS[account.plan],
    resetsAt: watDay().resetsAt.toISOString(),
    costs: CREDIT_COSTS,
    coins: round2(account.coins ?? 0),
    shareable: shareableOf(account),
    dailySendLimit: DAILY_SEND_LIMIT,
    planUntil: account.plan !== 'free' && account.planUntil ? account.planUntil.toISOString() : null,
    renewing: account.plan !== 'free' && Boolean(account.renewing),
    billing: billingConfigured(),
  };
}

/** The account as of today, refilled first if a new Lagos day has started. */
async function currentAccount(userId: string): Promise<CreditAccountDoc> {
  const { day } = watDay();
  const existing = await CreditAccountModel.findOne({ userId });
  if (!existing) {
    try {
      return await CreditAccountModel.create({ userId, plan: 'free', day, balance: allowanceOf('free') });
    } catch (error) {
      // Two first requests at once: the other one created it.
      if ((error as { code?: number }).code !== 11000) throw error;
      return (await CreditAccountModel.findOne({ userId }))!;
    }
  }
  // A paid plan whose time ran out goes back to free; today's credits shrink to the free amount.
  if (existing.plan !== 'free' && existing.planUntil && existing.planUntil.getTime() < Date.now()) {
    await CreditAccountModel.updateOne(
      { userId, plan: existing.plan, planUntil: existing.planUntil },
      { $set: { plan: 'free', planUntil: null, renewing: false, balance: Math.min(existing.balance, allowanceOf('free')) } },
    );
    return currentAccount(userId);
  }
  if (existing.day === day) return existing;
  // Refill once: only the request that still sees yesterday's date writes. Coins are kept.
  const refilled = await CreditAccountModel.findOneAndUpdate(
    { userId, day: existing.day },
    { $set: { day, balance: allowanceOf(existing.plan) } },
    { returnDocument: 'after' },
  );
  return refilled ?? (await CreditAccountModel.findOne({ userId }))!;
}

/** One month after `from`, plus the grace for a renewal. */
function monthAfter(from: Date): Date {
  const next = new Date(from);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return new Date(next.getTime() + GRACE_MS);
}

/**
 * Turns on (or extends) a paid plan after a successful payment. A payment seen twice (webhook
 * and the app's own check) only counts once. Today's credits go straight up to the new amount.
 */
export async function activatePlan(input: { userId: string; plan: 'plus' | 'vip'; reference: string; amountKobo: number; paidAt: Date; customer?: string | null }): Promise<CreditBalance | null> {
  try {
    await PaymentModel.create({ reference: input.reference, userId: input.userId, plan: input.plan, amountKobo: input.amountKobo, paidAt: input.paidAt });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) return null;
    throw error;
  }
  const account = await currentAccount(input.userId);
  // Paying again for the same plan before it ends adds a month on top; a new plan starts now.
  const base = account.plan === input.plan && account.planUntil && account.planUntil > input.paidAt ? new Date(account.planUntil.getTime() - GRACE_MS) : input.paidAt;
  const updated = await CreditAccountModel.findOneAndUpdate(
    { userId: input.userId },
    {
      $set: {
        plan: input.plan,
        planUntil: monthAfter(base),
        renewing: true,
        balance: Math.max(account.day === watDay().day ? account.balance : 0, allowanceOf(input.plan)),
        day: watDay().day,
        ...(input.customer ? { paystackCustomer: input.customer } : {}),
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) return null;
  announce(input.userId, updated);
  return toBalance(updated);
}

/** Keeps Paystack's subscription details, so the person can cancel from the app. */
export async function rememberSubscription(customer: string, code: string, emailToken: string): Promise<void> {
  await CreditAccountModel.updateOne({ paystackCustomer: customer }, { $set: { subscriptionCode: code, emailToken, renewing: true } });
}

/** The subscription will not renew: the plan stays until its end date. */
export async function markNotRenewing(filter: { userId?: string; customer?: string }): Promise<CreditBalance | null> {
  const query = filter.userId ? { userId: filter.userId } : { paystackCustomer: filter.customer };
  const updated = await CreditAccountModel.findOneAndUpdate(query, { $set: { renewing: false } }, { returnDocument: 'after' });
  if (!updated) return null;
  announce(updated.userId, updated);
  return toBalance(updated);
}

export async function getCredits(userId: string): Promise<CreditBalance> {
  return toBalance(await currentAccount(userId));
}

function announce(userId: string, account: AccountLike): void {
  emitToUser(userId, 'credits:update', toBalance(account));
}

/**
 * Takes the cost of `action` before the paid work starts: from today's credits first, then from
 * coins. Throws CREDITS_EXHAUSTED when too few are left. Returns a refund to call if the work
 * then fails, so failures cost nothing.
 */
export async function spendCredits(userId: string, action: CreditAction): Promise<() => Promise<void>> {
  const cost = CREDIT_COSTS[action];
  const account = await currentAccount(userId);
  if (DAILY_CREDITS[account.plan] === null) return async () => undefined;

  // Each update only matches while enough is left, so parallel spends cannot overdraw.
  let from: 'balance' | 'coins' = 'balance';
  let updated = await CreditAccountModel.findOneAndUpdate(
    { userId, day: account.day, balance: { $gte: cost } },
    [{ $set: addRounded('balance', -cost) }],
    { returnDocument: 'after', updatePipeline: true },
  );
  if (!updated) {
    from = 'coins';
    updated = await CreditAccountModel.findOneAndUpdate({ userId, coins: { $gte: cost } }, [{ $set: addRounded('coins', -cost) }], { returnDocument: 'after', updatePipeline: true });
  }
  if (!updated) {
    announce(userId, await currentAccount(userId));
    throw new AppError(
      402,
      'CREDITS_EXHAUSTED',
      'You have used today’s credits. They refill at midnight (Lagos time), or upgrade for more.',
    );
  }
  announce(userId, updated);

  const spentDay = updated.day;
  let refunded = false;
  return async () => {
    if (refunded) return;
    refunded = true;
    try {
      // A daily-credit refund that lands after midnight is dropped: the new day brought a full balance.
      const back =
        from === 'coins'
          ? await CreditAccountModel.findOneAndUpdate({ userId }, [{ $set: addRounded('coins', cost) }], { returnDocument: 'after', updatePipeline: true })
          : await CreditAccountModel.findOneAndUpdate({ userId, day: spentDay }, [{ $set: addRounded('balance', cost) }], { returnDocument: 'after', updatePipeline: true });
      if (back) announce(userId, back);
    } catch (error) {
      logger.warn('Credit refund failed', error);
    }
  };
}

/**
 * Sends CWC from one person to another in a single database transaction: the sender's credits
 * (today's first, then coins) go down and the receiver's coins go up together, or nothing changes.
 */
export async function transferCredits(fromUserId: string, toUserId: string, amount: number): Promise<{ transfer: CreditTransfer; balance: CreditBalance }> {
  const { transfers, balance } = await transferCreditsToMany(fromUserId, [toUserId], amount);
  return { transfer: transfers[0]!, balance };
}

/**
 * Sends `amountEach` to every person in `toUserIds`, all or nothing: one transaction takes the total
 * from the sender (today's credits first, then coins) and credits each person.
 */
export async function transferCreditsToMany(
  fromUserId: string,
  toUserIds: string[],
  amountEach: number,
): Promise<{ transfers: CreditTransfer[]; balance: CreditBalance }> {
  if (!isCoinAmount(amountEach)) throw badRequest('VALIDATION_ERROR', 'Send at least 0.01 CWC, with up to two decimal places.');
  amountEach = round2(amountEach);
  const recipients = [...new Set(toUserIds)];
  if (recipients.length === 0) throw badRequest('VALIDATION_ERROR', 'Choose who gets the coins.');
  if (recipients.includes(fromUserId)) throw badRequest('CANNOT_SEND_SELF', 'You can’t send coins to yourself.');
  for (const id of recipients) await assertNotBlocked(fromUserId, id);
  if ((await UserModel.countDocuments({ _id: { $in: recipients } })) !== recipients.length) {
    throw notFound('USER_NOT_FOUND', 'We couldn’t find that person.');
  }
  const amount = round2(amountEach * recipients.length);

  // Make sure every account exists and is on today's date before the transaction.
  const sender = await currentAccount(fromUserId);
  await Promise.all(recipients.map((id) => currentAccount(id)));
  const unlimited = DAILY_CREDITS[sender.plan] === null;
  if (unlimited && (sender.coins ?? 0) < amount) {
    throw badRequest('UNLIMITED_PLAN_SHARE', 'On an unlimited plan you can send only coins you received.');
  }
  if (amount > round2(DAILY_SEND_LIMIT - sentTodayOf(sender))) {
    throw badRequest('SEND_LIMIT_REACHED', `You can send up to ${DAILY_SEND_LIMIT} CWC a day.`);
  }

  const { day } = watDay();
  const session = await mongoose.startSession();
  let transferDocs: CreditTransferDoc[] = [];
  let after: CreditAccountDoc | null = null;
  try {
    await session.withTransaction(async () => {
      transferDocs = [];
      const fresh = await CreditAccountModel.findOne({ userId: fromUserId }).session(session);
      if (!fresh || fresh.day !== day) throw badRequest('CREDITS_INSUFFICIENT', 'Your balance changed. Try again.');
      const fromBalance = unlimited ? 0 : round2(Math.min(fresh.balance, amount));
      const fromCoins = round2(amount - fromBalance);
      const sentToday = fresh.sentDay === day ? fresh.sentToday : 0;
      if (fromCoins > round2(fresh.coins)) throw badRequest('CREDITS_INSUFFICIENT', 'You don’t have enough coins for that.');
      if (round2(sentToday + amount) > DAILY_SEND_LIMIT) throw badRequest('SEND_LIMIT_REACHED', `You can send up to ${DAILY_SEND_LIMIT} CWC a day.`);

      // Matches only the exact state read above, so a parallel spend makes this fail instead of overdrawing.
      after = await CreditAccountModel.findOneAndUpdate(
        { userId: fromUserId, day, balance: { $gte: fromBalance }, coins: { $gte: fromCoins } },
        [{ $set: { ...addRounded('balance', -fromBalance), ...addRounded('coins', -fromCoins), sentDay: day, sentToday: round2(sentToday + amount) } }],
        { returnDocument: 'after', session, updatePipeline: true },
      );
      if (!after) throw badRequest('CREDITS_INSUFFICIENT', 'You don’t have enough coins for that.');
      const credited = await CreditAccountModel.updateMany({ userId: { $in: recipients } }, [{ $set: addRounded('coins', amountEach) }], { session, updatePipeline: true });
      if (credited.matchedCount !== recipients.length) throw notFound('USER_NOT_FOUND', 'We couldn’t find that person.');
      transferDocs = await CreditTransferModel.create(
        recipients.map((toUserId) => ({ fromUserId, toUserId, amount: amountEach })),
        { session, ordered: true },
      );
    });
  } finally {
    await session.endSession();
  }
  const senderAfter = after as CreditAccountDoc | null;
  if (transferDocs.length !== recipients.length || !senderAfter) throw badRequest('CREDITS_INSUFFICIENT', 'You don’t have enough coins for that.');

  announce(fromUserId, senderAfter);
  const receivers = await CreditAccountModel.find({ userId: { $in: recipients } });
  for (const receiver of receivers) announce(receiver.userId, receiver);
  return {
    transfers: transferDocs.map((doc) => ({ transferId: String(doc._id), fromUserId, toUserId: doc.toUserId, amount: amountEach, createdAt: doc.createdAt.toISOString() })),
    balance: toBalance(senderAfter),
  };
}

/** Recent transfers in or out, newest first. */
export async function listTransfers(userId: string, limit = 30): Promise<CreditTransfer[]> {
  const rows = await CreditTransferModel.find({ $or: [{ fromUserId: userId }, { toUserId: userId }] })
    .sort({ createdAt: -1 })
    .limit(limit);
  return rows.map((row) => ({
    transferId: String(row._id),
    fromUserId: row.fromUserId,
    toUserId: row.toUserId,
    amount: row.amount,
    createdAt: row.createdAt.toISOString(),
  }));
}

/** Runs paid work, refunding its credits if the work fails. */
export async function withCredits<T>(userId: string, action: CreditAction, work: () => Promise<T>): Promise<T> {
  const refund = await spendCredits(userId, action);
  try {
    return await work();
  } catch (error) {
    await refund();
    throw error;
  }
}

export async function removeCredits(userId: string): Promise<void> {
  await CreditAccountModel.deleteOne({ userId });
}
