import assert from 'node:assert/strict';
import { test } from 'node:test';

import './env';
import { acceptTranslation, canMakeAppLanguage } from '../src/services/uiLanguages';

test('a translation that drops a placeholder keeps the English', () => {
  assert.equal(acceptTranslation('Hello {{name}}', 'Habari {{name}}'), 'Habari {{name}}');
  assert.equal(acceptTranslation('Hello {{name}}', 'Habari'), 'Hello {{name}}');
  assert.equal(acceptTranslation('{{count}} left', '{{ count }} zimebaki'), '{{ count }} zimebaki');
  assert.equal(acceptTranslation('Save', ''), 'Save');
});

test('only extra supported languages are made on request', () => {
  assert.equal(canMakeAppLanguage('sw'), true);
  assert.equal(canMakeAppLanguage('yo'), false);
  assert.equal(canMakeAppLanguage('en'), false);
  assert.equal(canMakeAppLanguage('not-a-language'), false);
});
