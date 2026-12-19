import assert from 'node:assert/strict';
import { test } from 'node:test';

import './env';
import { legacyForms, normalizePhone, regionOf } from '../src/utils/phone';

test('normalizePhone turns local Nigerian numbers into E.164', () => {
  assert.equal(normalizePhone('08031234567'), '+2348031234567');
  assert.equal(normalizePhone('+234 803 123 4567'), '+2348031234567');
  assert.equal(normalizePhone('(0803) 123-4567'), '+2348031234567');
});

test('normalizePhone uses the region given for numbers without a country code', () => {
  assert.equal(normalizePhone('020 7946 0958', 'GB'), '+442079460958');
});

test('normalizePhone refuses text that is not a phone number', () => {
  assert.equal(normalizePhone('12'), null);
  assert.equal(normalizePhone('hello'), null);
  assert.equal(normalizePhone(''), null);
});

test('regionOf reads the country from an E.164 number', () => {
  assert.equal(regionOf('+2348031234567'), 'NG');
  assert.equal(regionOf('+442079460958'), 'GB');
});

test('legacyForms lists the old ways a number was stored', () => {
  assert.deepEqual(legacyForms('+2348031234567'), ['+2348031234567', '2348031234567', '08031234567', '8031234567']);
});
