// End-to-end round (2026-12-04): UI audit fixes.
// - Starter titles must fit on one line in the home cards: the longest
//   title that fit was 27 chars ("Review my HackerOne programs"); the
//   Bugcrowd one wrapped at 32, so it was shortened to 30 (verified in the
//   headless render, not just by count).
import test from 'node:test';
import assert from 'node:assert/strict';
import en from '../src/i18n/en.js';

test('starter titles fit on one line (<= 30 chars)', () => {
  for (const [key, starter] of Object.entries(en.starters)) {
    assert.ok(
      starter.title.length <= 30,
      `${key}: "${starter.title}" is ${starter.title.length} chars and wraps to two lines`,
    );
  }
});
