import { Schema, model, type HydratedDocument } from 'mongoose';

import type { CreditPlan } from '../types/shared';

export interface ICreditAccount {
  userId: string;
  plan: CreditPlan;
  /** The Lagos calendar day (YYYY-MM-DD) the balance belongs to; a new day refills it. */
  day: string;
  balance: number;
  /** ChatWazobia Coins received from others; never reset. */
  coins: number;
  /** Lagos day of `sentToday`. */
  sentDay: string;
  /** CWC sent on `sentDay`, for the daily sending limit. */
  sentToday: number;
  /** When the paid plan ends unless it renews; null on free. */
  planUntil: Date | null;
  /** The paid plan renews by itself each month (false once cancelled). */
  renewing: boolean;
  paystackCustomer: string | null;
  subscriptionCode: string | null;
  /** Paystack's token for cancelling the subscription. */
  emailToken: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type CreditAccountDoc = HydratedDocument<ICreditAccount>;

const creditAccountSchema = new Schema<ICreditAccount>(
  {
    userId: { type: String, required: true, unique: true },
    plan: { type: String, enum: ['free', 'plus', 'vip'], default: 'free' },
    day: { type: String, required: true },
    balance: { type: Number, required: true, min: 0 },
    coins: { type: Number, default: 0, min: 0 },
    sentDay: { type: String, default: '' },
    sentToday: { type: Number, default: 0, min: 0 },
    planUntil: { type: Date, default: null },
    renewing: { type: Boolean, default: false },
    paystackCustomer: { type: String, default: null, index: true },
    subscriptionCode: { type: String, default: null },
    emailToken: { type: String, default: null },
  },
  { timestamps: true },
);

export const CreditAccountModel = model<ICreditAccount>('CreditAccount', creditAccountSchema);
