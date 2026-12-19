import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryRow, memoryRows, withMemoryContent, withoutMemory } from '../src/features/settings/memoryRows.js';

const good = { id: 'mem_abc123', content: 'Prefers Hinglish replies', createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z' };

test('a real memories payload passes through', () => {
  const rows = memoryRows({ items: [good] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'mem_abc123');
  assert.equal(rows[0].content, 'Prefers Hinglish replies');
  assert.equal(rows[0].date, '2026-12-02T10:00:00.000Z');
});

test('junk payloads render as empty, never throw', () => {
  for (const data of [null, undefined, 'x', 5, [], {}, { items: 'x' }, { items: { 0: good } }, { items: null }]) {
    assert.deepEqual(memoryRows(data), []);
  }
});

test('junk rows coerce: no crash, no object content, no unsafe id', () => {
  const rows = memoryRows({
    items: [
      null, 'x', [], 42,
      { id: 'mem_ok', content: { text: 'hi' } },
      { id: 'mem_num', content: 42 },
      { id: '../admin', content: 'path id' },
      { id: 123, content: 'numeric id' },
      { content: 'no id at all' },
      good,
      { ...good }, // duplicate id
    ],
  });
  assert.equal(rows.length, 11);
  for (const row of rows) {
    assert.equal(typeof row.content, 'string');
    assert.equal(typeof row.key, 'string');
  }
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  assert.equal(rows[4].content, '');
  assert.equal(rows[4].id, 'mem_ok');
  assert.equal(rows[5].content, '');
  assert.equal(rows[6].id, '');
  assert.equal(rows[6].content, 'path id');
  assert.equal(rows[7].id, '');
  assert.equal(rows[8].id, '');
  assert.equal(rows[9].id, 'mem_abc123');
  assert.notEqual(rows[9].key, rows[10].key);
});

test('content caps at the backend create limit, real text untouched', () => {
  assert.equal(memoryRow({ id: 'mem_a', content: 'x'.repeat(4000) }).content.length, 4000);
  assert.equal(memoryRow({ id: 'mem_a', content: 'x'.repeat(100000) }).content.length, 4000);
});

test('junk dates read as no date; updatedAt junk falls back to createdAt', () => {
  assert.equal(memoryRow({ id: 'mem_a', content: 'x', updatedAt: { y: 1 }, createdAt: good.createdAt }).date, good.createdAt);
  assert.equal(memoryRow({ id: 'mem_a', content: 'x', updatedAt: 'not-a-date', createdAt: 123 }).date, null);
  assert.equal(memoryRow({ id: 'mem_a', content: 'x', updatedAt: '2026-13-40T99:99:99Z' }).date, null);
});

test('row count is a runaway brake, not a page size', () => {
  const items = Array.from({ length: 5000 }, (_, i) => ({ id: `mem_${i}`, content: 'x' }));
  assert.equal(memoryRows({ items }).length, 200);
});

test('edit/delete folds survive junk current payloads', () => {
  assert.deepEqual(withMemoryContent(null, 'mem_a', 'new'), { items: [] });
  assert.deepEqual(withoutMemory('junk', 'mem_a'), { items: [] });
  assert.deepEqual(withMemoryContent({ items: 'x' }, 'mem_a', 'new'), { items: [] });
  const edited = withMemoryContent({ items: [null, good], total: 1 }, 'mem_abc123', 'updated');
  assert.equal(edited.items[0], null);
  assert.equal(edited.items[1].content, 'updated');
  assert.equal(edited.total, 1);
  assert.equal(withMemoryContent({ items: [good] }, 'mem_abc123', { x: 1 }).items[0].content, '');
  const removed = withoutMemory({ items: [null, good, { id: 'mem_other', content: 'y' }] }, 'mem_abc123');
  assert.deepEqual(removed.items.map((i) => i?.id ?? null), [null, 'mem_other']);
});

test('3000-trial junk fuzz never throws and always yields renderable rows', () => {
  const junk = [null, undefined, 0, 1, NaN, '', 'x', true, [], {}, [null], { id: {} }, { content: [] }, Symbol.iterator ? 'sym' : 'x'];
  let seed = 42;
  const pick = () => junk[(seed = (seed * 1103515245 + 12345) % 2147483648) % junk.length];
  for (let trial = 0; trial < 3000; trial += 1) {
    const items = Array.from({ length: trial % 7 }, () => ({ id: pick(), content: pick(), updatedAt: pick(), createdAt: pick() }));
    const rows = memoryRows(trial % 3 === 0 ? { items } : pick());
    for (const row of rows) {
      assert.equal(typeof row.key, 'string');
      assert.equal(typeof row.content, 'string');
      assert.ok(row.id === '' || /^[A-Za-z0-9_-]{1,80}$/.test(row.id));
      assert.ok(row.date === null || typeof row.date === 'string');
    }
    withMemoryContent({ items }, pick(), pick());
    withoutMemory({ items }, pick());
  }
});
