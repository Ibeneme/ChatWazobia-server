import { Schema, model } from 'mongoose';

/** The app's interface texts translated by AI into one extra app language, shared by everyone. */
export interface IUiTranslation {
  language: string;
  /** Which set of English texts this was made from; a new app version makes a new one. */
  version: string;
  status: 'pending' | 'ready' | 'failed';
  strings: Record<string, string>;
  updatedAt: Date;
}

const uiTranslationSchema = new Schema<IUiTranslation>(
  {
    language: { type: String, required: true },
    version: { type: String, required: true },
    status: { type: String, enum: ['pending', 'ready', 'failed'], required: true },
    strings: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, minimize: false },
);
uiTranslationSchema.index({ language: 1, version: 1 }, { unique: true });

export const UiTranslationModel = model<IUiTranslation>('UiTranslation', uiTranslationSchema);
