// Cycles R/S/T (2026-12-17 night round 4):
// R — malformed cursors/limits are 400s, never silent first/empty pages.
// S — speech chunks never exceed maxLen; table separators/rules/images
//     are not spoken as punctuation.
// T — redaction covers the secrets the server actually holds (Groq STT,
//     Resend, VAPID...) plus their key shapes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLimit, encodeCursor, decodeCursor, decodeIndexCursor, pageArray, newestFirst } from '../src/lib/pagination.js';
import { speakable, speechChunks } from '../src/services/speakable.js';

const isValidation = (e) => e?.code === 'validation' && e?.status === 400;

test('R: pageArray rejects non-string cursors instead of coercing them', () => {
  const items = [{ k: '2026-01-03|a' }, { k: '2026-01-02|b' }, { k: '2026-01-01|c' }];
  const page = (cursor) => pageArray(items, { cursor, limit: 2, keyOf: (i) => i.k, compare: newestFirst });
  for (const bad of [{}, [], 123, true, '']) {
    assert.throws(() => page(encodeCursor(bad)), isValidation, JSON.stringify(bad));
  }
  // A real cursor still pages exactly.
  const first = page(undefined);
  assert.deepEqual(first.items.map((i) => i.k), ['2026-01-03|a', '2026-01-02|b']);
  assert.deepEqual(page(first.nextCursor).items.map((i) => i.k), ['2026-01-01|c']);
  assert.throws(() => pageArray(items, { limit: 0, keyOf: (i) => i.k, compare: newestFirst }), isValidation);
});

test('R: decodeCursor caps size and type; index cursor must be a non-negative integer', () => {
  assert.throws(() => decodeCursor(encodeCursor('x'.repeat(5000))), isValidation);
  assert.throws(() => decodeCursor(12345), isValidation);
  assert.equal(decodeCursor(undefined), null);
  assert.equal(decodeIndexCursor(encodeCursor(7)), 7);
  assert.equal(decodeIndexCursor(undefined), null);
  for (const bad of [{}, '7', -1, 1.5, [7]]) {
    assert.throws(() => decodeIndexCursor(encodeCursor(bad)), isValidation, JSON.stringify(bad));
  }
});

test('R: parseLimit only accepts plain decimal integers', () => {
  assert.equal(parseLimit('25'), 25);
  assert.equal(parseLimit(25), 25);
  assert.equal(parseLimit(undefined), parseLimit(''));
  for (const bad of ['0x10', '1e2', '2.5', '-3', '0', true, ['5'], {}, 'five']) {
    assert.throws(() => parseLimit(bad), isValidation, JSON.stringify(bad));
  }
});

test('S: speechChunks never returns a chunk longer than maxLen', () => {
  const chunks = speechChunks(`start ${'x'.repeat(300)} end.`, 220);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 220), chunks.map((c) => c.length).join(','));
  // Surrogate pairs are not split.
  const emoji = speechChunks('😀'.repeat(300), 100);
  assert.ok(emoji.every((c) => Array.from(c).length <= 100 && !/[\uD800-\uDBFF]$/.test(c)));
  assert.deepEqual(speechChunks('One. Two!'), ['One.', 'Two!']);
});

test('S: speakable drops table separators, rules and image URLs', () => {
  const said = speakable('| Bug | Sev |\n|---|---|\n| XSS | High |\n\n---\n\n![screenshot proof](https://x.test/a.png) done');
  assert.ok(!said.includes('---'), said);
  assert.ok(!said.includes('x.test'), said);
  assert.match(said, /screenshot proof/);
  assert.match(said, /XSS/);
});

test('T: server-held secret values and shapes are redacted', async () => {
  process.env.STT_API_KEY = 'gsk_' + 'a'.repeat(40);
  process.env.RESEND_API_KEY = 're_' + 'b'.repeat(32);
  process.env.VAPID_PRIVATE_KEY = 'vapid-private-value-123456';
  const { redactSecrets, containsServerSecret, maskServerSecrets } = await import('../src/lib/redact.js');
  const text = `groq ${process.env.STT_API_KEY} resend ${process.env.RESEND_API_KEY} vapid ${process.env.VAPID_PRIVATE_KEY}`;
  const out = redactSecrets(text);
  assert.ok(!out.includes(process.env.STT_API_KEY), out);
  assert.ok(!out.includes(process.env.RESEND_API_KEY), out);
  assert.ok(!out.includes(process.env.VAPID_PRIVATE_KEY), out);
  assert.equal(containsServerSecret(text), true);
  assert.ok(!JSON.stringify(maskServerSecrets({ note: text })).includes('gsk_'));
  // Shapes redact even when the value is not ours (target-found keys in logs).
  for (const shape of ['gsk_' + 'c'.repeat(40), 're_' + 'd'.repeat(32), 'xoxb-1234567890-abcdefghijkl', 'AKIAIOSFODNN7EXAMPLE', 'glpat-' + 'e'.repeat(24)]) {
    assert.ok(!redactSecrets(`leak ${shape} end`).includes(shape), shape);
  }
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIBsecretmaterial\n-----END PRIVATE KEY-----';
  assert.ok(!redactSecrets(`key:\n${pem}\nafter`).includes('MIIBsecretmaterial'));
  // Ordinary words survive.
  assert.equal(redactSecrets('the report is ready'), 'the report is ready');
});
