// Armory bounty range (2026-12-19 frontend cycle): bountyRange comes
// straight from the API (a Mixed field on the server), and formatBounty
// handed its currency to Intl unchecked — a missing/junk currency threw
// TypeError/RangeError and took the whole program list down with it,
// Infinity rendered "$∞", and a min above the max printed backwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { formatBounty } from '../src/features/armory/format.js';

test('real ranges keep their shape', () => {
  assert.equal(formatBounty({ max: 15000, currency: 'USD' }), '$15,000');
  assert.equal(formatBounty({ min: 100, max: 15000, currency: 'USD' }), '$100 – $15,000');
  assert.equal(formatBounty({ max: '15000', currency: 'usd' }), '$15,000');
});

test('junk currency shows the plain amount instead of throwing', () => {
  assert.equal(formatBounty({ max: 15000 }), '15,000');
  assert.equal(formatBounty({ max: 15000, currency: 'US!' }), '15,000');
  assert.equal(formatBounty({ min: 100, max: 15000, currency: null }), '100 – 15,000');
});

test('junk amounts render empty / drop the bad end, never $∞ or backwards', () => {
  assert.equal(formatBounty(null), '');
  assert.equal(formatBounty({}), '');
  assert.equal(formatBounty({ max: Infinity, currency: 'USD' }), '');
  assert.equal(formatBounty({ max: -100, currency: 'USD' }), '');
  assert.equal(formatBounty({ max: true, currency: 'USD' }), '');
  assert.equal(formatBounty({ min: 20000, max: 100, currency: 'USD' }), '$100');
  assert.equal(formatBounty({ min: -5, max: 100, currency: 'USD' }), '$100');
  assert.equal(formatBounty({ min: 'abc', max: 100, currency: 'USD' }), '$100');
});
