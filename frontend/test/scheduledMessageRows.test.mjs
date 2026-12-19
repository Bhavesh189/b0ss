import assert from 'node:assert/strict';
import test from 'node:test';
import { scheduledMessageRows } from '../src/features/avatarPanel/scheduledMessageRows.js';

const real = {
  id: 'msg_abc123',
  title: 'Check the hunt status',
  prompt: 'Check the hunt status and tell me what changed',
  nextRunAt: '2026-12-20T10:00:00.000Z',
  status: 'active',
};

test('real scheduled messages pass through exact, soonest first', () => {
  const rows = scheduledMessageRows({
    items: [
      { ...real, id: 'msg_later', prompt: 'Later one', nextRunAt: '2026-12-21T10:00:00.000Z' },
      real,
      { ...real, id: 'msg_notime', prompt: '', title: 'Title only', nextRunAt: null },
    ],
  });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].id, 'msg_abc123');
  assert.equal(rows[0].text, real.prompt);
  assert.equal(rows[0].nextRunAt, real.nextRunAt);
  assert.equal(rows[0].canCancel, true);
  assert.equal(rows[1].id, 'msg_later');
  // No prompt: the title is the fallback, as before; no time sorts last.
  assert.equal(rows[2].text, 'Title only');
  assert.equal(rows[2].nextRunAt, null);
});

test('junk page and rows render inert, never throw, never cancellable', () => {
  for (const data of [null, undefined, 'x', 5, [], { items: 'x' }, { items: {} }]) {
    assert.deepEqual(scheduledMessageRows(data), []);
  }
  const rows = scheduledMessageRows({
    items: [
      null, 'x', [], 42,
      {
        id: '../../admin/feed/x', prompt: { evil: 1 }, title: ['T'],
        nextRunAt: 'not-a-date',
      },
      { ...real, nextRunAt: '2026-13-99T99:99:99Z' },
      real,
      { ...real, prompt: 'Duplicate id row' }, // one message, one row
      { id: 42, prompt: 'x'.repeat(9000), nextRunAt: { at: 1 } },
    ],
  });
  assert.equal(rows.length, 3);
  const junk = rows.find((r) => r.text === '');
  assert.ok(junk);
  assert.equal(junk.id, '');
  assert.equal(junk.canCancel, false);
  assert.equal(junk.nextRunAt, null);
  // Junk date never poses as a real run time.
  assert.equal(rows.find((r) => r.id === real.id).nextRunAt, null);
  const long = rows.find((r) => r.text.startsWith('xxx'));
  assert.ok(long.text.length <= 4000);
  assert.equal(long.canCancel, false);
  // Keys unique even for junk rows.
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
});

test('list is capped at the backend limit', () => {
  const items = Array.from({ length: 500 }, (_, i) => ({ ...real, id: `msg_${i}` }));
  assert.equal(scheduledMessageRows({ items }).length, 200);
});

test('junk fuzz never throws and only safe ids can cancel', () => {
  const junk = [null, undefined, 0, '', 'x', [], {}, { id: '../x' }, { prompt: [] },
    { nextRunAt: 123 }, { id: 'ok_id-1', prompt: 'hi', nextRunAt: '2026-12-20' },
    { id: 'a/b', prompt: 'hi' }, { id: 'x'.repeat(200), prompt: 'hi' }];
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let trial = 0; trial < 3000; trial += 1) {
    const items = Array.from({ length: Math.floor(rand() * 8) },
      () => junk[Math.floor(rand() * junk.length)]);
    const rows = scheduledMessageRows({ items });
    for (const row of rows) {
      assert.equal(typeof row.text, 'string');
      assert.ok(row.text.length <= 4000);
      if (row.canCancel) assert.match(row.id, /^[A-Za-z0-9_-]{1,80}$/);
      if (row.nextRunAt !== null) assert.ok(!Number.isNaN(new Date(row.nextRunAt).getTime()));
    }
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
    assert.equal(new Set(rows.filter((r) => r.id).map((r) => r.id)).size,
      rows.filter((r) => r.id).length);
  }
});
