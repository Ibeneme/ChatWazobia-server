import { isSupportedLanguage } from '../config/languages';
import { LanguageInfoModel } from '../models/LanguageInfo';
import { PINNED_PEOPLE, withPinnedPeople } from '../config/pinnedPeople';
import type { LanguageDetails } from '../types/shared';
import { describeLanguage } from './openai';

/** Bump when the prompt or the pinned people change, so older write-ups are made again. */
const VERSION = 2;

const inFlight = new Map<string, Promise<LanguageDetails>>();

/** The write-up about `language` in the reader's language; made once by AI, then kept for everyone. */
export async function languageDetails(language: string, reader: string): Promise<LanguageDetails> {
  if (!isSupportedLanguage(language)) throw new Error('unsupported language');
  const readerCode = isSupportedLanguage(reader) ? reader : 'en';
  const saved = await LanguageInfoModel.findOne({ language, reader: readerCode, version: VERSION }).lean();
  if (saved) return saved.details;

  const key = `${language}:${readerCode}`;
  const running = inFlight.get(key);
  if (running) return running;
  const job = (async () => {
    const made = await describeLanguage(language, readerCode, PINNED_PEOPLE[language] ?? []);
    const details: LanguageDetails = { ...made, people: withPinnedPeople(language, made.people) };
    await LanguageInfoModel.updateOne({ language, reader: readerCode, version: VERSION }, { $set: { details } }, { upsert: true });
    return details;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}
