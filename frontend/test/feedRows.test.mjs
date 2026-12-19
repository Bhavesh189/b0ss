/*
  Feed page over a junk payload: FeedPage.jsx rendered items/mine fields
  straight to React, so a null row threw, an object title crashed React
  ("Objects are not valid as a React child"), a junk severity became a
  made-up CSS class, duplicate/missing ids reused the wrong row, and a
  non-array items/timeline threw on .map. Row builders must coerce
  everything to renderable text with unique keys.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feedView, feedRow, mergeFeedItem } from '../src/features/feed/feedRows.js';

const leavesOk = (v) => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(leavesOk);
  if (v && typeof v === 'object') return Object.values(v).every(leavesOk);
  return false;
};

test('feed: junk payload shapes render empty, never throw', () => {
  for (const junk of [null, undefined, 42, 'x', [], { items: 'nope', mine: {} }, { items: [null, 7, 's', []], mine: [null] }]) {
    const view = feedView(junk);
    assert.ok(Array.isArray(view.items) && Array.isArray(view.mine));
    assert.ok(leavesOk(view), JSON.stringify(view));
  }
  assert.deepEqual(feedView(null), { items: [], mine: [], awaitingDisclosure: 0 });
});

test('feed: object title/priority/program coerced, severity whitelisted', () => {
  const row = feedRow({
    id: 'a1', title: { evil: 1 }, priority: ['P1'], program: { name: 'x' },
    platformName: 'HackerOne', severity: 'critical; } body{display:none',
    disclosedAt: { at: 1 }, publicUrl: { href: 'x' },
    timeline: [null, { label: { x: 1 }, at: 5 }, { label: 'Triaged', at: '2026-12-01T00:00:00Z' }],
  });
  assert.equal(row.title, '');
  assert.equal(row.priority, '');
  assert.equal(row.program, 'HackerOne'); // falls back to platform name
  assert.equal(row.severity, 'none');
  assert.equal(row.disclosedAt, '');
  assert.equal(row.publicUrl, '');
  assert.deepEqual(row.timeline, [
    { key: 'step-0', label: 'Triaged', at: '2026-12-01T00:00:00Z' },
  ]);
  assert.ok(leavesOk(row));
});

test('feed: real row passes through, keys unique on duplicate/missing ids', () => {
  const view = feedView({
    items: [
      { id: 'x', title: 'Stored XSS', priority: 'P2', program: 'Acme', platformName: 'Bugcrowd', severity: 'high', disclosedAt: '2026-11-02T00:00:00Z', publicUrl: 'https://bugcrowd.com/x', timeline: [{ label: 'Hunt started', at: '2026-10-01T00:00:00Z' }] },
      { id: 'x', title: 'Dupe id' },
      { title: 'No id' },
      { id: 9, title: 'Numeric id' },
    ],
    mine: [{ id: 'x', title: 'Mine', optedOut: 'yes', hiddenByAdmin: 1 }],
    awaitingDisclosure: '3',
  });
  assert.equal(view.items[0].title, 'Stored XSS');
  assert.equal(view.items[0].severity, 'high');
  assert.equal(view.items[0].publicUrl, 'https://bugcrowd.com/x');
  const keys = view.items.map((i) => i.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(view.items[3].id, '9');
  assert.equal(view.mine[0].optedOut, false); // only real true counts
  assert.equal(view.mine[0].hiddenByAdmin, false);
  assert.equal(view.awaitingDisclosure, 3);
});

test('feed: awaitingDisclosure junk/negative is zero, lists capped', () => {
  assert.equal(feedView({ awaitingDisclosure: -2 }).awaitingDisclosure, 0);
  assert.equal(feedView({ awaitingDisclosure: {} }).awaitingDisclosure, 0);
  const many = feedView({ items: Array.from({ length: 500 }, (_, i) => ({ id: String(i), title: 't' })) });
  assert.ok(many.items.length <= 100);
  const steps = feedRow({ timeline: Array.from({ length: 500 }, () => ({ label: 's' })) });
  assert.ok(steps.timeline.length <= 50);
});

test('feed: mergeFeedItem survives junk current/next', () => {
  assert.ok(leavesOk(mergeFeedItem(null, null)));
  const current = { items: [{ id: 'a', title: 'A' }], mine: [{ id: 'a', title: 'A', optedOut: false }] };
  const opted = mergeFeedItem(current, { id: 'a', title: 'A', optedOut: true });
  assert.equal(opted.items.length, 0);
  assert.equal(opted.mine[0].optedOut, true);
  const back = mergeFeedItem(opted, { id: 'a', title: 'A', optedOut: false });
  assert.equal(back.items.length, 1);
  assert.equal(back.items[0].mine, true);
  const hidden = mergeFeedItem({ items: [], mine: [] }, { id: 'b', title: 'B', hiddenByAdmin: true });
  assert.equal(hidden.items.length, 0); // admin-hidden never re-enters public list
});
