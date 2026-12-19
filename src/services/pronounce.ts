import crypto from 'crypto';

import { SpeechClipModel } from '../models/SpeechClip';
import { synthesizeSpeech, transcribeAudio, type SabiPersona } from './openai';
import { saveFile } from './storage';

/** Languages the word games teach. */
export const GAME_LANGUAGES = ['en', 'yo', 'ig', 'ha', 'fr', 'es', 'de', 'ja'] as const;
export type GameLanguage = (typeof GAME_LANGUAGES)[number];

/** Languages the transcription models accept as a hint. Yoruba, Igbo and Hausa are refused, so they go unhinted. */
const TRANSCRIBE_HINTS: ReadonlySet<string> = new Set(['en', 'fr', 'es', 'de', 'ja']);

/** A score at or above this counts as said right. Generous: tones and accents vary and the transcript is a guess. */
export const PASS_SCORE = 0.7;

/** Lower-case letters and digits only, accents and tone marks removed, so "Ẹ ṣé!" and "e se" compare equal. */
export function normalizeSpoken(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function levenshtein(a: string[], b: string[]): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** Letters compared: no spaces (scripts without spaces work) and runs of one letter folded ("kaaaro" = "kaaro"). */
const letters = (text: string) => [...normalizeSpoken(text).replace(/ /g, '').replace(/(\p{L})\1+/gu, '$1')];

/** 0–1 likeness of what was heard to one accepted answer. */
export function likeness(heard: string, expected: string): number {
  const a = letters(heard);
  const b = letters(expected);
  if (b.length === 0) return 0;
  if (a.length === 0) return 0;
  return Math.max(0, 1 - levenshtein(a, b) / Math.max(a.length, b.length));
}

/** Best likeness against any accepted spelling. */
export function scoreSpoken(heard: string, accepted: string[]): number {
  return accepted.reduce((best, answer) => Math.max(best, likeness(heard, answer)), 0);
}

export async function checkPronunciation(
  audio: { buffer: Buffer; fileName: string; mimeType: string },
  language: GameLanguage,
  accepted: string[],
): Promise<{ heard: string; score: number; passed: boolean }> {
  const { text } = await transcribeAudio(audio.buffer, audio.fileName, audio.mimeType, TRANSCRIBE_HINTS.has(language) ? language : undefined);
  const score = Math.round(scoreSpoken(text, accepted) * 100) / 100;
  return { heard: text, score, passed: score >= PASS_SCORE };
}

/** A Sabi reply read aloud in that Sabi's voice, made once and then served from storage. */
export async function sabiSpeech(persona: SabiPersona, text: string): Promise<string> {
  const key = crypto.createHash('sha1').update(`sabi:v3:${persona}\n${text}`).digest('hex');
  const cached = await SpeechClipModel.findOne({ key }).lean();
  if (cached) return cached.url;
  const audio = await synthesizeSpeech(text, persona);
  const stored = await saveFile(`assistant/speech/${key}.mp3`, audio, 'audio/mpeg');
  await SpeechClipModel.updateOne({ key }, { $setOnInsert: { key, url: stored.url } }, { upsert: true });
  return stored.url;
}

/** Spoken audio for a game word, made once and then served from storage. */
export async function gameSpeech(language: GameLanguage, text: string): Promise<string> {
  const key = crypto.createHash('sha1').update(`${language}\n${text}`).digest('hex');
  const cached = await SpeechClipModel.findOne({ key }).lean();
  if (cached) return cached.url;
  const audio = await synthesizeSpeech(text);
  const stored = await saveFile(`games/speech/${key}.mp3`, audio, 'audio/mpeg');
  await SpeechClipModel.updateOne({ key }, { $setOnInsert: { key, url: stored.url } }, { upsert: true });
  return stored.url;
}
