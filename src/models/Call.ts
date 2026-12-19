import { Schema, model, type HydratedDocument } from 'mongoose';
import type { CallStatus, CallType } from '../types/shared';

export interface ICall {
  callId: string;
  type: CallType;
  status: CallStatus;
  callerId: string;
  calleeId: string;
  startedAt: Date;
  answeredAt?: Date | null;
  endedAt?: Date | null;
  durationSeconds: number;
  /** People who deleted this call from their own log. */
  hiddenFor: string[];
}

export type CallDoc = HydratedDocument<ICall>;

const callSchema = new Schema<ICall>(
  {
    callId: { type: String, required: true, unique: true },
    hiddenFor: { type: [String], default: [] },
    type: { type: String, enum: ['audio', 'video'], required: true },
    status: {
      type: String,
      enum: ['ringing', 'active', 'ended', 'missed', 'rejected', 'cancelled', 'busy'],
      required: true,
    },
    callerId: { type: String, required: true, index: true },
    calleeId: { type: String, required: true, index: true },
    startedAt: { type: Date, default: Date.now },
    answeredAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    durationSeconds: { type: Number, default: 0 },
  },
  { timestamps: true },
);

export const CallModel = model<ICall>('Call', callSchema);
