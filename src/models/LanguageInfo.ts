import { Schema, model } from 'mongoose';

import type { LanguageDetails } from '../types/shared';

/** What the app shows about a language (where it is spoken, origin, today, people), per reading language. */
export interface ILanguageInfo {
  language: string;
  /** The language the details are written in: the reader's app language. */
  reader: string;
  version: number;
  details: LanguageDetails;
}

const languageInfoSchema = new Schema<ILanguageInfo>(
  {
    language: { type: String, required: true },
    reader: { type: String, required: true },
    version: { type: Number, required: true },
    details: { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: true, minimize: false },
);
languageInfoSchema.index({ language: 1, reader: 1, version: 1 }, { unique: true });

export const LanguageInfoModel = model<ILanguageInfo>('LanguageInfo', languageInfoSchema);
