import type { Request } from 'express';

/** The first app version that shows each newer feature; older builds don't get it. */
export const FEATURE_VERSIONS = {
  official: '1.2.0',
  groupInvitations: '1.2.0',
} as const;

const parts = (version: string) => version.split('.').map((part) => Number.parseInt(part, 10) || 0);

/** true when `version` is `minimum` or newer. Builds before 1.2.0 sent no version: those are old. */
export function atLeast(version: string | null | undefined, minimum: string): boolean {
  if (!version) return false;
  const have = parts(version);
  const need = parts(minimum);
  for (let index = 0; index < Math.max(have.length, need.length); index += 1) {
    const a = have[index] ?? 0;
    const b = need[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** The app version a request came from (X-App-Version), or null for builds before 1.2.0. */
export function appVersionOf(req: Request): string | null {
  const value = req.header('x-app-version')?.trim();
  return value && /^\d+(\.\d+){0,3}$/.test(value) ? value : null;
}
