import { Schema, model } from 'mongoose';

import type { CreditPlan } from '../types/shared';

/** One successful subscription payment. The unique reference makes a repeated webhook harmless. */
export interface IPayment {
  reference: string;
  userId: string;
  plan: CreditPlan;
  amountKobo: number;
  paidAt: Date;
  createdAt: Date;
}

export const PaymentModel = model<IPayment>(
  'Payment',
  new Schema<IPayment>(
    {
      reference: { type: String, required: true, unique: true },
      userId: { type: String, required: true, index: true },
      plan: { type: String, enum: ['plus', 'vip'], required: true },
      amountKobo: { type: Number, required: true },
      paidAt: { type: Date, required: true },
    },
    { timestamps: true },
  ),
);
