import { APP_LANGUAGES, isSupportedLanguage } from '../config/languages';
import source from '../config/ui-en.json';
import { UiTranslationModel } from '../models/UiTranslation';
import { logger } from '../utils/logger';
import { aiConfigured, translateUiBatch } from './openai';

const ENGLISH: Record<string, string> = source.strings;
export const UI_VERSION: string = source.version;

const BATCH = 120;
const PARALLEL = 4;
/** A job that has not finished after this long is taken to have died with its server. */
const STALE_MS = 15 * 60_000;

/** Languages the app already ships with; every other supported language is made on request. */
export function isBuiltInAppLanguage(code: string): boolean {
  return (APP_LANGUAGES as readonly string[]).includes(code);
}

export function canMakeAppLanguage(code: string): boolean {
  return isSupportedLanguage(code) && !isBuiltInAppLanguage(code);
}

const placeholders = (text: string): string => (text.match(/\{\{\s*\w+\s*\}\}/g) ?? []).map((p) => p.replace(/\s/g, '')).sort().join('|');

/** A translation is used only if it kept every placeholder of the English; otherwise the English stays. */
export function acceptTranslation(english: string, translated: string | undefined): string {
  if (!translated || !translated.trim()) return english;
  return placeholders(english) === placeholders(translated) ? translated : english;
}

const running = new Set<string>();

async function build(language: string): Promise<void> {
  const keys = Object.keys(ENGLISH);
  const batches: string[][] = [];
  for (let index = 0; index < keys.length; index += BATCH) batches.push(keys.slice(index, index + BATCH));
  const strings: Record<string, string> = {};
  let failed = 0;
  for (let index = 0; index < batches.length; index += PARALLEL) {
    await Promise.all(
      batches.slice(index, index + PARALLEL).map(async (batch) => {
        const texts: Record<string, string> = Object.fromEntries(batch.map((key) => [key, ENGLISH[key] ?? ""]));
        try {
          const out = await translateUiBatch(texts, language);
          for (const key of batch) strings[key] = acceptTranslation(ENGLISH[key] ?? "", out[key]);
        } catch {
          failed += 1;
        }
      }),
    );
  }
  // A few lost batches still leave a usable language (those texts stay English); most lost means try again later.
  const ok = failed <= Math.floor(batches.length / 4);
  await UiTranslationModel.updateOne({ language, version: UI_VERSION }, { $set: { status: ok ? 'ready' : 'failed', strings: ok ? strings : {} } });
  logger.info(`App language ${language}: ${ok ? 'ready' : 'failed'} (${failed}/${batches.length} batches lost)`);
}

export interface UiLanguageState {
  status: 'pending' | 'ready' | 'failed';
  version: string;
  strings?: Record<string, string>;
}

/** The app texts in an extra language: ready, or being made now (asked again in a few seconds). */
export async function appLanguage(language: string): Promise<UiLanguageState> {
  const found = await UiTranslationModel.findOne({ language, version: UI_VERSION }).lean();
  if (found?.status === 'ready') return { status: 'ready', version: UI_VERSION, strings: found.strings };
  const stale = found && found.status === 'pending' && Date.now() - new Date(found.updatedAt).getTime() > STALE_MS;
  if (found?.status === 'pending' && !stale) return { status: 'pending', version: UI_VERSION };
  if (!aiConfigured()) return { status: 'failed', version: UI_VERSION };
  const key = `${language}:${UI_VERSION}`;
  if (!running.has(key)) {
    running.add(key);
    await UiTranslationModel.updateOne({ language, version: UI_VERSION }, { $set: { status: 'pending', strings: {} } }, { upsert: true });
    void build(language)
      .catch((error: unknown) => {
        logger.warn(`App language ${language} not made: ${String(error)}`);
        return UiTranslationModel.updateOne({ language, version: UI_VERSION }, { $set: { status: 'failed' } });
      })
      .finally(() => running.delete(key));
  }
  return { status: 'pending', version: UI_VERSION };
}
