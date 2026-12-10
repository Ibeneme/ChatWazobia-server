import assert from 'node:assert/strict';
import { PASS_SCORE, likeness, normalizeSpoken, scoreSpoken } from '../src/services/pronounce';

let passed = 0;
const check = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`ok  ${name}`);
};

check('tone marks and punctuation are ignored', () => assert.equal(normalizeSpoken('Ẹ ṣé!'), 'e se'));
check('German ß and accents fold', () => assert.equal(normalizeSpoken('Wie heißt du?'), 'wie heißt du'));
check('drawn-out vowels and tones still match', () => assert.equal(scoreSpoken('Ẹ káàárọ̀', ['E kaaro']), 1));
check('a close attempt passes', () => assert.ok(likeness('fischers fritz fischt frische fisch', 'Fischers Fritz fischt frische Fische') >= PASS_SCORE));
check('a different word fails', () => assert.ok(likeness('banana', 'omi') < PASS_SCORE));
check('empty transcript fails', () => assert.equal(likeness('', 'omi'), 0));
check('Japanese kana compares without spaces', () => assert.equal(scoreSpoken('ありがとう。', ['ありがとう']), 1));
check('the best accepted spelling wins', () => assert.equal(scoreSpoken('arigato', ['ありがとう', 'arigato']), 1));
check('spacing differences do not matter', () => assert.equal(likeness('na gode', 'Nagode'), 1));
console.log(`\n${passed} passed`);
