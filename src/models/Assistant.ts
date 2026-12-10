import { Schema, model, type Types } from 'mongoose';

export interface IAssistantAttachment {
  kind: 'image' | 'video';
  path: string;
  url: string;
  posterUrl: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}

export interface IAssistantThread {
  userId: Types.ObjectId;
  title: string;
  createdAt: Date;
  updatedAt: Date;
}

const assistantThreadSchema = new Schema<IAssistantThread>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, default: '', maxlength: 60 },
  },
  { timestamps: true },
);

assistantThreadSchema.index({ userId: 1, updatedAt: -1 });

export const AssistantThreadModel = model<IAssistantThread>('AssistantThread', assistantThreadSchema);

export interface IAssistantMessage {
  userId: Types.ObjectId;
  /** Missing only on messages written before topics existed; they are moved into a thread on first load. */
  threadId?: Types.ObjectId | null;
  role: 'user' | 'assistant';
  content: string;
  attachments: IAssistantAttachment[];
  createdAt: Date;
}

const attachmentSchema = new Schema<IAssistantAttachment>(
  {
    kind: { type: String, enum: ['image', 'video'], required: true },
    path: { type: String, required: true },
    url: { type: String, required: true },
    posterUrl: { type: String, default: null },
    durationMs: { type: Number, default: null },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
  },
  { _id: false },
);

const assistantMessageSchema = new Schema<IAssistantMessage>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    threadId: { type: Schema.Types.ObjectId, ref: 'AssistantThread', default: null },
    role: { type: String, enum: ['user', 'assistant'], required: true },
    // A question may be only a photo or video, so the text can be empty.
    content: { type: String, default: '' },
    attachments: { type: [attachmentSchema], default: [] },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

assistantMessageSchema.index({ userId: 1, createdAt: 1 });
assistantMessageSchema.index({ threadId: 1, createdAt: 1 });

export const AssistantMessageModel = model<IAssistantMessage>('AssistantMessage', assistantMessageSchema);

export interface ICreation {
  userId: Types.ObjectId;
  prompt: string;
  url: string;
  path: string;
  createdAt: Date;
}

const creationSchema = new Schema<ICreation>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    prompt: { type: String, default: '' },
    url: { type: String, required: true },
    path: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

creationSchema.index({ userId: 1, createdAt: -1 });

export const CreationModel = model<ICreation>('Creation', creationSchema);

/** A Studio image being made in the background. Removed once it finishes or fails. */
export interface IStudioJob {
  userId: Types.ObjectId;
  kind: 'generate' | 'edit';
  prompt: string;
  stage: 'painting' | 'saving';
  /** The usage day whose slot this job holds, so a failed job can give it back. */
  day: string;
  createdAt: Date;
}

const studioJobSchema = new Schema<IStudioJob>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: ['generate', 'edit'], required: true },
    prompt: { type: String, default: '' },
    stage: { type: String, enum: ['painting', 'saving'], default: 'painting' },
    day: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

studioJobSchema.index({ userId: 1, createdAt: -1 });

export const StudioJobModel = model<IStudioJob>('StudioJob', studioJobSchema);

/** Studio images created per user per UTC day ("YYYY-MM-DD"); deleting a creation does not give a slot back. */
export interface IStudioUsage {
  userId: Types.ObjectId;
  day: string;
  images: number;
}

const studioUsageSchema = new Schema<IStudioUsage>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  day: { type: String, required: true },
  images: { type: Number, default: 0 },
});

studioUsageSchema.index({ userId: 1, day: 1 }, { unique: true });

export const StudioUsageModel = model<IStudioUsage>('StudioUsage', studioUsageSchema);
