import { Schema, model, type Types } from 'mongoose';
import type { UploadKind } from '../types/shared';

/** Record of a stored file, so messages can only reference files their sender uploaded. */
export interface IUpload {
  userId: Types.ObjectId;
  kind: UploadKind;
  path: string;
  url: string;
  mimeType: string;
  size: number;
  /** Videos only. */
  posterUrl?: string | null;
  posterPath?: string | null;
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
  createdAt: Date;
}

const uploadSchema = new Schema<IUpload>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, enum: ['image', 'voice', 'avatar', 'video'], required: true },
    path: { type: String, required: true, unique: true },
    url: { type: String, required: true },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
    posterUrl: { type: String, default: null },
    posterPath: { type: String, default: null },
    durationMs: { type: Number, default: null },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export const UploadModel = model<IUpload>('Upload', uploadSchema);
