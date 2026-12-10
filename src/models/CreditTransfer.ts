import { Schema, model, type HydratedDocument } from 'mongoose';

/** One CWC transfer between two people; the record both sides can trust. */
export interface ICreditTransfer {
  fromUserId: string;
  toUserId: string;
  amount: number;
  /** Chat message that shows the transfer, once posted. */
  messageId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type CreditTransferDoc = HydratedDocument<ICreditTransfer>;

const creditTransferSchema = new Schema<ICreditTransfer>(
  {
    fromUserId: { type: String, required: true, index: true },
    toUserId: { type: String, required: true, index: true },
    amount: { type: Number, required: true, min: 0.01 },
    messageId: { type: String, default: null },
  },
  { timestamps: true },
);

export const CreditTransferModel = model<ICreditTransfer>('CreditTransfer', creditTransferSchema);
