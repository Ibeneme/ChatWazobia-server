/**
 * Writes the app's English interface texts to the server, which translates them into the
 * extra app languages. Run from the server folder after changing the app's en.ts:  npx tsx scripts/export-ui-strings.ts
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { en } from '../../ChatWazobia/src/i18n/locales/en';

const flat: Record<string, string> = {};
function walk(node: unknown, path: string[]): void {
  if (typeof node === 'string') flat[path.join('.')] = node;
  else if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) walk(value, [...path, key]);
}
walk(en, []);
const version = createHash('sha256').update(JSON.stringify(flat)).digest('hex').slice(0, 16);
const target = join(__dirname, '..', 'src', 'config', 'ui-en.json');
writeFileSync(target, `${JSON.stringify({ version, strings: flat }, null, 0)}\n`);
console.log(`${Object.keys(flat).length} texts, version ${version} -> ${target}`);
