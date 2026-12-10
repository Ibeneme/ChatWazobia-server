import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';
import { env } from '../config/env';

/**
 * Normalises user input to E.164 (e.g. 08031234567 -> +2348031234567).
 * `region` is the fallback country for numbers written without a country code.
 */
export function normalizePhone(input: string, region: string = env.DEFAULT_PHONE_REGION): string | null {
  const cleaned = input.replace(/[^\d+]/g, '');
  if (cleaned.length < 7) return null;
  const parsed = parsePhoneNumberFromString(cleaned, region.toUpperCase() as CountryCode);
  if (!parsed || !parsed.isPossible()) return null;
  return parsed.number;
}

/** Country of an E.164 number, used as the default region for that user's contacts. */
export function regionOf(e164: string): string {
  return parsePhoneNumberFromString(e164)?.country ?? env.DEFAULT_PHONE_REGION;
}

/** Forms a number may have been stored in by the previous (non-normalising) server. */
export function legacyForms(e164: string): string[] {
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed) return [e164];
  const national = parsed.nationalNumber;
  return [e164, e164.slice(1), `0${national}`, national];
}
