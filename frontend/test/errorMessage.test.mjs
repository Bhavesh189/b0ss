import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { errorMessage } from '../src/utils/errors.js';

// Error codes/messages arrive from API payloads and stored chat messages,
// so junk shapes must never crash the screen that shows the error.
test('prototype-named codes fall back instead of throwing', () => {
  for (const code of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__']) {
    const out = errorMessage({ code, message: 'boom' });
    assert.equal(typeof out, 'string', code);
    assert.ok(out.length > 0, code);
  }
});

test('non-string server messages are never returned raw', () => {
  for (const message of [{ x: 1 }, ['a'], 42, true, null, undefined]) {
    const out = errorMessage({ code: 'validation', message });
    assert.equal(typeof out, 'string');
    assert.ok(out.length > 0);
  }
});

test('blank and oversized server messages are tamed', () => {
  assert.ok(errorMessage({ code: 'validation', message: '   ' }).trim().length > 0);
  const long = errorMessage({ code: 'validation', message: 'x'.repeat(100_000) });
  assert.ok(long.length <= 501, `capped, got ${long.length}`);
});

test('known codes and plain server messages still read as before', () => {
  assert.match(errorMessage({ code: 'network' }), /connection/i);
  assert.equal(errorMessage({ code: 'validation', message: 'Bad input' }), 'Bad input');
  assert.equal(errorMessage({ code: 'budget_exceeded', message: 'Out of tokens' }), 'Out of tokens');
  assert.equal(errorMessage(null), '');
  assert.equal(typeof errorMessage('boom'), 'string');
  assert.equal(typeof errorMessage({ code: 42, message: {} }), 'string');
});

test('budget error in chat renders through errorMessage, not raw payload', () => {
  const src = readFileSync(new URL('../src/features/chat/MessageBubble.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\{message\.error\.message\}/);
  assert.match(src, /errorMessage\(message\.error\)/);
});
