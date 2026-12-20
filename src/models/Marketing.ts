import { Schema, model } from 'mongoose';

/** One push in the daily plan: written by an admin, or picked each day from the game templates. */
export interface IMarketingSlot {
  slotId: string;
  /** Local time, HH:MM, in the plan's time zone. */
  time: string;
  mode: 'auto' | 'custom';
  title: string;
  body: string;
  /** Screen it opens, such as /games. */
  route: string;
}

export interface IMarketingPlan {
  key: 'main';
  enabled: boolean;
  timezone: string;
  slots: IMarketingSlot[];
  updatedBy: string | null;
}

const slotSchema = new Schema<IMarketingSlot>(
  {
    slotId: { type: String, required: true },
    time: { type: String, required: true },
    mode: { type: String, enum: ['auto', 'custom'], default: 'auto' },
    title: { type: String, default: '' },
    body: { type: String, default: '' },
    route: { type: String, default: '/games' },
  },
  { _id: false },
);

export const MarketingPlanModel = model<IMarketingPlan>(
  'MarketingPlan',
  new Schema<IMarketingPlan>(
    {
      key: { type: String, enum: ['main'], unique: true, default: 'main' },
      enabled: { type: Boolean, default: false },
      timezone: { type: String, default: 'Africa/Lagos' },
      slots: { type: [slotSchema], default: [] },
      updatedBy: { type: String, default: null },
    },
    { timestamps: true },
  ),
);

/** A push sent by an admin or the daily plan; one per slot per day keeps the plan from repeating. */
export interface IAnnouncement {
  title: string;
  body: string;
  route: string;
  audience: 'all' | 'selected';
  userIds: string[];
  sentBy: string | null;
  /** Set for daily-plan sends: `<YYYY-MM-DD>:<slotId>`. */
  planKey?: string | null;
  reached: number;
  createdAt: Date;
}

const announcementSchema = new Schema<IAnnouncement>(
    {
      title: { type: String, required: true },
      body: { type: String, required: true },
      route: { type: String, default: '' },
      audience: { type: String, enum: ['all', 'selected'], required: true },
      userIds: { type: [String], default: [] },
      sentBy: { type: String, default: null },
      // Left out (not null) on hand-sent announcements: only daily-plan sends carry a key.
      planKey: { type: String },
      reached: { type: Number, default: 0 },
    },
    { timestamps: true },
);
/** One send per plan slot; hand-sent announcements have no key and never clash. */
announcementSchema.index({ planKey: 1 }, { unique: true, name: 'planKey_auto_unique', partialFilterExpression: { planKey: { $type: 'string' } } });

export const AnnouncementModel = model<IAnnouncement>('Announcement', announcementSchema);

/**
 * The first index counted every hand-sent announcement's null key as a value, so the second one
 * failed with a duplicate key. Drop it, clear stored nulls, and build the partial index instead.
 */
export async function repairAnnouncementIndex(): Promise<void> {
  const indexes = await AnnouncementModel.collection.indexes().catch(() => []);
  if (indexes.some((index) => index.name === 'planKey_1')) await AnnouncementModel.collection.dropIndex('planKey_1');
  await AnnouncementModel.updateMany({ planKey: null }, { $unset: { planKey: 1 } });
  await AnnouncementModel.createIndexes();
}
