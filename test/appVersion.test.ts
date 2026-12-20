import assert from 'node:assert/strict';
import { test } from 'node:test';

import { atLeast } from '../src/utils/appVersion';

test('atLeast compares app versions part by part, and a missing version is old', () => {
  assert.equal(atLeast('1.2.0', '1.2.0'), true);
  assert.equal(atLeast('1.10.0', '1.2.0'), true);
  assert.equal(atLeast('2.0', '1.2.0'), true);
  assert.equal(atLeast('1.1.9', '1.2.0'), false);
  assert.equal(atLeast(null, '1.2.0'), false);
});
