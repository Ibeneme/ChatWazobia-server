import assert from 'node:assert/strict';
import { test } from 'node:test';

import './env';
import { LANGUAGES, isSupportedLanguage, languageName } from '../src/config/languages';

const NIGERIAN = ['yo', 'ig', 'ha', 'pcm', 'ff', 'kr', 'tiv', 'ibb', 'efi', 'bin', 'urh', 'iso', 'ijc', 'ijn', 'nup', 'igl', 'idu', 'igb', 'gbr', 'its', 'ish', 'ets', 'anw', 'bom', 'jbu', 'ogo', 'ikw', 'ego', 'bwr', 'mrt', 'mzm', 'tan'];

test('every language code is listed once', () => {
  const codes = LANGUAGES.map((language) => language.code);
  assert.equal(new Set(codes).size, codes.length);
});

test('Nigerian languages can be chosen for translation, with names', () => {
  for (const code of NIGERIAN) {
    assert.ok(isSupportedLanguage(code), `${code} is not offered`);
    assert.notEqual(languageName(code), code, `${code} has no name`);
  }
});

test('unknown codes are refused', () => {
  assert.equal(isSupportedLanguage('xx'), false);
  assert.equal(isSupportedLanguage(''), false);
});
