import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PINNED_PEOPLE, withPinnedPeople } from '../src/services/languageInfo';

test('Chris Oyakhilome leads the Esan list even when the AI puts him later', () => {
  const people = withPinnedPeople('ish', [
    { name: 'Someone Else', note: 'A singer.' },
    { name: 'Chris Oyakhilome', note: 'Fondateur de Christ Embassy.' },
  ]);
  assert.equal(people[0]?.name, 'Pastor Chris Oyakhilome');
  assert.equal(people[0]?.note, 'Fondateur de Christ Embassy.');
  assert.equal(people.filter((person) => person.name.includes('Oyakhilome')).length, 1);
  assert.equal(people.at(-1)?.name, 'Someone Else');
});

test('Goodluck Jonathan is first for Ijaw when the AI leaves him out', () => {
  const people = withPinnedPeople('ijc', [{ name: 'Someone Else', note: 'A writer.' }]);
  assert.equal(people[0]?.name, 'Goodluck Jonathan');
  assert.equal(people.length, (PINNED_PEOPLE.ijc?.length ?? 0) + 1);
});

test('languages without pinned people keep the AI order', () => {
  const list = [{ name: 'A', note: '' }, { name: 'B', note: '' }];
  assert.deepEqual(withPinnedPeople('bin', list), list);
});
