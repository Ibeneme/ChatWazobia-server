import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withPinnedPeople } from '../src/services/languageInfo';

test('Chris Oyakhilome leads the Esan list even when the AI puts him later', () => {
  const people = withPinnedPeople('ish', [
    { name: 'Someone Else', note: 'A singer.' },
    { name: 'Chris Oyakhilome', note: 'Fondateur de Christ Embassy.' },
  ]);
  assert.equal(people[0]?.name, 'Pastor Chris Oyakhilome');
  assert.equal(people[0]?.note, 'Fondateur de Christ Embassy.');
  assert.equal(people.length, 2);
});

test('Goodluck Jonathan is added first for Ijaw when the AI leaves him out', () => {
  const people = withPinnedPeople('ijc', [{ name: 'Someone Else', note: 'A writer.' }]);
  assert.deepEqual(people.map((person) => person.name), ['Goodluck Jonathan', 'Someone Else']);
});

test('languages without pinned people keep the AI order', () => {
  const list = [{ name: 'A', note: '' }, { name: 'B', note: '' }];
  assert.deepEqual(withPinnedPeople('yo', list), list);
});
