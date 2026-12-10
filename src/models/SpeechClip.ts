import { Schema, model } from 'mongoose';

/** Cached text-to-speech audio for game words, shared by every player. */
export interface ISpeechClip {
  /** sha1 of `${language}\n${text}`. */
  key: string;
  url: string;
  createdAt: Date;
}

const speechClipSchema = new Schema<ISpeechClip>(
  {
    key: { type: String, required: true, unique: true },
    url: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export const SpeechClipModel = model<ISpeechClip>('SpeechClip', speechClipSchema);
