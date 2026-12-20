import { isSupportedLanguage } from '../config/languages';
import { LanguageInfoModel } from '../models/LanguageInfo';
import type { LanguageDetails, LanguagePerson } from '../types/shared';
import { describeLanguage } from './openai';

/** Bump when the prompt or the pinned people change, so older write-ups are made again. */
const VERSION = 1;

/**
 * People who always lead their language's list, in English; the AI writes the note in the reader's
 * language, and they are put back first if it leaves them out or moves them.
 */
export const PINNED_PEOPLE: Record<string, LanguagePerson[]> = {
  ish: [{ name: 'Pastor Chris Oyakhilome', note: 'Founder and president of Christ Embassy (LoveWorld), from Edo State.' }],
  ijc: [{ name: 'Goodluck Jonathan', note: 'President of Nigeria from 2010 to 2015, from Bayelsa State.' }],
};

const inFlight = new Map<string, Promise<LanguageDetails>>();

/** Keeps the pinned people first, in order, without listing anyone twice. */
export function withPinnedPeople(language: string, people: LanguagePerson[]): LanguagePerson[] {
  const pinned = PINNED_PEOPLE[language] ?? [];
  const same = (a: string, b: string) => a.toLowerCase().replace(/^(pastor|dr\.?|chief)\s+/g, '').trim() === b.toLowerCase().replace(/^(pastor|dr\.?|chief)\s+/g, '').trim();
  // The pinned name is kept as written here; the AI's note (in the reader's language) is used when it has one.
  const first = pinned.map((pin) => ({ name: pin.name, note: people.find((person) => same(person.name, pin.name))?.note || pin.note }));
  const rest = people.filter((person) => !pinned.some((pin) => same(person.name, pin.name)));
  return [...first, ...rest].slice(0, 8);
}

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
