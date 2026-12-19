import assert from 'node:assert/strict';
import test from 'node:test';
import { adminFeedPage } from '../src/features/admin/adminFeedRows.js';

const real = {
  id: '66f1a2b3c4d5e6f7a8b9c0d1',
  credit: 'B0SS',
  platform: 'hackerone',
  platformName: 'HackerOne',
  program: 'Example Program',
  title: 'IDOR in invoice export',
  severity: 'high',
  priority: 'P2',
  disclosedAt: '2026-12-10T10:00:00.000Z',
  publicUrl: 'https://hackerone.com/reports/123',
  optedOut: false,
  hiddenByAdmin: true,
  verifiedVia: 'hackerone_api',
};

test('a real admin feed page passes through with exact shapes', () => {
  const page = adminFeedPage({
    items: [real, { ...real, id: '66f1a2b3c4d5e6f7a8b9c0d2', platform: 'bugcrowd', platformName: 'Bugcrowd', program: '', priority: 'P4', optedOut: true, hiddenByAdmin: false, verifiedVia: 'bugcrowd_public_page' }],
  });
  assert.equal(page.items.length, 2);
  const [row, bc] = page.items;
  assert.equal(row.id, real.id);
  assert.equal(row.title, 'IDOR in invoice export');
  assert.equal(row.priority, 'P2');
  assert.equal(row.program, 'Example Program');
  assert.equal(row.disclosedAt, real.disclosedAt);
  assert.equal(row.verifiedLabel, 'verified via HackerOne API');
  assert.equal(row.optedOut, false);
  assert.equal(row.hiddenByAdmin, true);
  assert.equal(row.canToggle, true);
  // No program name: the platform name is the fallback, as before.
  assert.equal(bc.program, 'Bugcrowd');
  assert.equal(bc.verifiedLabel, 'verified via Bugcrowd public page');
  assert.equal(bc.optedOut, true);
  assert.equal(bc.hiddenByAdmin, false);
});

test('junk page and rows render inert, never throw, never toggleable', () => {
  for (const data of [null, undefined, 'x', 5, [], { items: 'x' }, { items: {} }]) {
    assert.deepEqual(adminFeedPage(data), { items: [] });
  }
  const page = adminFeedPage({
    items: [
      null, 'x', [], 42,
      {
        id: '../../admin/feed/x', title: { evil: 1 }, priority: { p: 1 },
        program: ['Prog'], platformName: { name: 'HackerOne' },
        disclosedAt: 'not-a-date', optedOut: 'false', hiddenByAdmin: 1,
        verifiedVia: { via: 'hackerone_api' },
      },
      // Junk verifiedVia must not fabricate a Bugcrowd verification.
      { ...real, id: '66f1a2b3c4d5e6f7a8b9c0d9', verifiedVia: 'carrier_pigeon', priority: 'P9 extra' },
      real,
      { ...real, title: 'Duplicate id row' }, // one finding, one row
    ],
  });
  assert.equal(page.items.length, 3);
  assert.equal(new Set(page.items.map((r) => r.key)).size, 3);
  const [junk, junkVia, good] = page.items;
  assert.equal(junk.id, '');
  assert.equal(junk.canToggle, false); // path-like id never reaches the hide route
  assert.equal(junk.title, '');
  assert.equal(junk.priority, '');
  assert.equal(junk.program, '');
  assert.equal(junk.disclosedAt, null);
  assert.equal(junk.optedOut, false); // string "false" is not an opt-out
  assert.equal(junk.hiddenByAdmin, false); // only a real boolean hides
  assert.equal(junk.verifiedLabel, '');
  assert.equal(junkVia.verifiedLabel, '');
  assert.equal(junkVia.priority, '');
  assert.equal(good.title, 'IDOR in invoice export');
});

test('unbounded text and list length are capped', () => {
  const page = adminFeedPage({
    items: Array.from({ length: 400 }, (_, i) => ({
      ...real, id: `id-${i}`, title: 't'.repeat(5000), program: 'p'.repeat(5000),
    })),
  });
  assert.equal(page.items.length, 300); // backend admin list limit
  assert.ok(page.items[0].title.length <= 300);
  assert.ok(page.items[0].program.length <= 120);
});

test('junk fuzz never throws and every row stays renderable', () => {
  const junk = [null, undefined, 0, 1, true, 'x', '', [], {}, { a: 1 }, Number.NaN, 'P1', '../../x', '2026-13-45'];
  let seed = 42;
  const pick = () => junk[(seed = (seed * 1103515245 + 12345) % 2147483648) % junk.length];
  for (let trial = 0; trial < 3000; trial += 1) {
    const page = adminFeedPage({
      items: Array.from({ length: 5 }, () => ({
        id: pick(), title: pick(), priority: pick(), program: pick(),
        platformName: pick(), disclosedAt: pick(), optedOut: pick(),
        hiddenByAdmin: pick(), verifiedVia: pick(),
      })),
    });
    for (const row of page.items) {
      assert.equal(typeof row.key, 'string');
      assert.match(row.id, /^[A-Za-z0-9_-]{0,80}$/);
      assert.equal(row.canToggle, row.id !== '');
      for (const field of ['title', 'priority', 'program', 'verifiedLabel']) {
        assert.equal(typeof row[field], 'string', field);
      }
      assert.ok(row.disclosedAt === null || !Number.isNaN(new Date(row.disclosedAt).getTime()));
      assert.equal(typeof row.optedOut, 'boolean');
      assert.equal(typeof row.hiddenByAdmin, 'boolean');
    }
  }
});
