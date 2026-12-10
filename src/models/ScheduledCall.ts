import { Schema, model, type HydratedDocument } from 'mongoose';

import type { CallType } from '../types/shared';

/** A call booked for later with any contact. People not on the app yet only remind the organiser. */
export interface IScheduledCall {
  organizerId: string;
  /** Set when the contact is on ChatWazobia; they are reminded too and can join. */
  inviteeId: string | null;
  contactName: string;
  contactPhone: string;
  type: CallType;
  at: Date;
  note: string;
  status: 'scheduled' | 'cancelled';
  /** Reminders already sent: five minutes before, and at the time. */
  remindedSoon: boolean;
  remindedDue: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type ScheduledCallDoc = HydratedDocument<IScheduledCall>;

const scheduledCallSchema = new Schema<IScheduledCall>(
  {
    organizerId: { type: String, required: true, index: true },
    inviteeId: { type: String, default: null, index: true },
    contactName: { type: String, default: '', maxlength: 120 },
    contactPhone: { type: String, default: '', maxlength: 32 },
    type: { type: String, enum: ['audio', 'video'], required: true },
    at: { type: Date, required: true, index: true },
    note: { type: String, default: '', maxlength: 200 },
    status: { type: String, enum: ['scheduled', 'cancelled'], default: 'scheduled' },
    remindedSoon: { type: Boolean, default: false },
    remindedDue: { type: Boolean, default: false },
  },
  { timestamps: true },
);

export const ScheduledCallModel = model<IScheduledCall>('ScheduledCall', scheduledCallSchema);
