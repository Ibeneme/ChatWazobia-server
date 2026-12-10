import { Schema, model, type HydratedDocument } from 'mongoose';

/** Someone I blocked: they can't message, call or send coins to me. */
export interface IBlock {
  userId: string;
  blockedId: string;
  createdAt: Date;
}
const blockSchema = new Schema<IBlock>({ userId: { type: String, required: true }, blockedId: { type: String, required: true } }, { timestamps: { createdAt: true, updatedAt: false } });
blockSchema.index({ userId: 1, blockedId: 1 }, { unique: true });
blockSchema.index({ blockedId: 1 });
export const BlockModel = model<IBlock>('Block', blockSchema);

export const REPORT_REASONS = ['spam', 'scam', 'harassment', 'hate', 'inappropriate', 'impersonation', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** A report about a person, or one of their messages flagged as spam. Reviewed by the team. */
export interface IReport {
  reporterId: string;
  targetId: string;
  reason: ReportReason;
  note: string;
  /** Set when a message was flagged; the text is kept so the team can review it after deletion. */
  messageId: string | null;
  messageText: string | null;
  conversationId: string | null;
  status: 'open' | 'reviewed';
  createdAt: Date;
}
const reportSchema = new Schema<IReport>(
  {
    reporterId: { type: String, required: true, index: true },
    targetId: { type: String, required: true, index: true },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    note: { type: String, default: '', maxlength: 500 },
    messageId: { type: String, default: null },
    messageText: { type: String, default: null },
    conversationId: { type: String, default: null },
    status: { type: String, enum: ['open', 'reviewed'], default: 'open', index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
reportSchema.index({ reporterId: 1, messageId: 1 }, { unique: true, partialFilterExpression: { messageId: { $type: 'string' } } });
export type ReportDoc = HydratedDocument<IReport>;
export const ReportModel = model<IReport>('Report', reportSchema);

/** A warning shown to a user: from the team, or automatic after several people report them. */
export interface IWarning {
  userId: string;
  reason: ReportReason;
  message: string;
  source: 'auto' | 'team';
  readAt: Date | null;
  createdAt: Date;
}
const warningSchema = new Schema<IWarning>(
  {
    userId: { type: String, required: true, index: true },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    message: { type: String, default: '', maxlength: 500 },
    source: { type: String, enum: ['auto', 'team'], required: true },
    readAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
export type WarningDoc = HydratedDocument<IWarning>;
export const WarningModel = model<IWarning>('Warning', warningSchema);
