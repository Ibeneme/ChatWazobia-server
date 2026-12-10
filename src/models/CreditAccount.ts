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
  },
  { timestamps: true },
);

export const CreditAccountModel = model<ICreditAccount>('CreditAccount', creditAccountSchema);
