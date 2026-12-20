import { isSupportedLanguage } from '../config/languages';
import { LanguageInfoModel } from '../models/LanguageInfo';
import type { LanguageDetails, LanguagePerson } from '../types/shared';
import { describeLanguage } from './openai';

/** Bump when the prompt or the pinned people change, so older write-ups are made again. */
const VERSION = 2;

/**
 * People who always lead their language's list, in English; the AI writes the note in the reader's
 * language, and they are put back first if it leaves them out or moves them.
 */
export const PINNED_PEOPLE: Record<string, LanguagePerson[]> = {
  ish: [
    { name: 'Pastor Chris Oyakhilome', note: 'Founder and president of Christ Embassy (LoveWorld), an Esan man from Edo State.' },
    { name: 'Anthony Enahoro', note: 'Independence leader who moved the 1953 motion for Nigeria\'s self-rule, from Uromi.' },
  ],
  ijc: [
    { name: 'Goodluck Jonathan', note: 'President of Nigeria from 2010 to 2015, from Otuoke in Bayelsa State.' },
    { name: 'Isaac Adaka Boro', note: 'Niger Delta activist and soldier, a hero of the Ijaw people.' },
    { name: 'Gabriel Okara', note: 'Poet and novelist, author of The Voice.' },
    { name: 'Timi Dakolo', note: 'Singer, from Bayelsa State.' },
  ],
  ig: [
    { name: 'Chinua Achebe', note: 'Novelist, author of Things Fall Apart.' },
    { name: 'Nnamdi Azikiwe', note: 'First President of Nigeria.' },
    { name: 'Chimamanda Ngozi Adichie', note: 'Novelist, author of Half of a Yellow Sun and Americanah.' },
    { name: 'Ngozi Okonjo-Iweala', note: 'Director-General of the World Trade Organization.' },
    { name: 'Flavour', note: 'Highlife singer known for his Igbo songs.' },
  ],
  yo: [
    { name: 'Wole Soyinka', note: 'Playwright, the first African to win the Nobel Prize in Literature.' },
    { name: 'Obafemi Awolowo', note: 'Independence leader and first Premier of the Western Region.' },
    { name: 'Fela Kuti', note: 'Musician who created Afrobeat.' },
    { name: 'Bola Ahmed Tinubu', note: 'President of Nigeria since 2023.' },
    { name: 'Wizkid', note: 'Afrobeats singer, a Grammy winner.' },
  ],
  ha: [
    { name: 'Ahmadu Bello', note: 'Sardauna of Sokoto and first Premier of Northern Nigeria.' },
    { name: 'Aliko Dangote', note: 'Businessman from Kano, founder of the Dangote Group.' },
    { name: 'Umaru Musa Yar\'Adua', note: 'President of Nigeria from 2007 to 2010.' },
  ],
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
