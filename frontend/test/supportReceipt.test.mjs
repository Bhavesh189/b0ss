import assert from 'node:assert/strict';
import test from 'node:test';
import { supportReceiptReference } from '../src/features/settings/supportReceipt.js';

// Real shapes: backend support routes answer { id: String(doc._id) } —
// a 24-char lowercase hex ObjectId; the dev mock answers fb_/iss_ +
// 8 base36 chars. Anything else must never reach the receipt <code>,
// where an object id crashed all of Settings right after a good send.
const REAL_ID = '66f1a2b3c4d5e6f7a8b9c0d1';

test('real backend and mock references pass through exact', () => {
  assert.equal(supportReceiptReference({ id: REAL_ID }), REAL_ID);
  assert.equal(supportReceiptReference({ id: 'fb_ab12cd34' }), 'fb_ab12cd34');
  assert.equal(supportReceiptReference({ id: 'iss_ab12cd34' }), 'iss_ab12cd34');
});

test('junk answers yield no reference, never a crash or junk text', () => {
  for (const raw of [
    null, undefined, '', 'sent', 42, true, [], [REAL_ID],
    {}, { id: null }, { id: undefined }, { id: '' },
    { id: { $oid: REAL_ID } }, { id: [REAL_ID] }, { id: 42 },
    { id: true }, { id: REAL_ID.toUpperCase() },
    { id: ` ${REAL_ID} ` }, { id: `${REAL_ID}x` },
    { id: REAL_ID.slice(1) }, { id: 'fb_AB12CD34' },
    { id: 'fb_ab12cd3' }, { id: 'fb_ab12cd345' },
    { id: 'x'.repeat(100000) }, { id: '<script>alert(1)</script>' },
    { id: '../../etc/passwd' },
  ]) {
    assert.equal(supportReceiptReference(raw), '', JSON.stringify(raw)?.slice(0, 60));
  }
});

test('junk fuzz: result is always a safe reference or empty', () => {
  const alphabet = 'abcdef0123456789_fbisxyz <>/."\'';
  let seed = 123456789;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 3000; i += 1) {
    const len = Math.floor(rand() * 40);
    let id = '';
    for (let j = 0; j < len; j += 1) id += alphabet[Math.floor(rand() * alphabet.length)];
    const raw = rand() < 0.3 ? { id: { nested: id } } : rand() < 0.2 ? id : { id };
    const out = supportReceiptReference(raw);
    assert.equal(typeof out, 'string');
    assert.ok(out === '' || /^[a-f0-9]{24}$/.test(out) || /^(fb|iss)_[a-z0-9]{8}$/.test(out), out);
  }
});
