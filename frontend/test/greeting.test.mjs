// Home greeting copy: "The night is yours, Bhavesh." (name + full stop added by HomeScreen).
import test from 'node:test';
import assert from 'node:assert/strict';
import en from '../src/i18n/en.js';

test('each part of the day says "The <part> is yours"', () => {
  assert.deepEqual(en.greeting, {
    morning: 'The morning is yours',
    afternoon: 'The afternoon is yours',
    evening: 'The evening is yours',
    night: 'The night is yours',
  });
  assert.equal(en.home.subtitle, 'What are we hunting today?');
});
