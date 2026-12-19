/**
 * Non-stop cycle — backend Feed rows must read junk-safe at source.
 * Public Feed + Admin Feed coerce before render, but toPublicItem /
 * adminListFeed passed the stored row raw: object title/program/
 * severity reached clients as stored, a path-like id went into the
 * opt-out/hide routes, junk verifiedVia posed as a verification,
 * string optedOut/hiddenByAdmin read truthy, timeline/publicUrl were
 * unbounded (a javascript: link included), a torn disclosedAt threw
 * building the page cursor, and a junk cursor date reached Mongo as
 * an Invalid Date. Mapper now applies the frontend rows caps/tokens;
 * valid rows keep exact shapes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { DisclosedFinding } = await import('../src/db/models/ops.js');
const {
  toPublicItem, adminListFeed, listFeedForUser, encodeFeedCursor, feedCursorFilter,
} = await import('../src/services/showcase.js');

const ID = '0123456789abcdef01234567';
const SUB = '1123456789abcdef01234567';
const AT = new Date('2026-12-19T10:00:00.000Z');
const valid = {
  _id: new mongoose.Types.ObjectId(ID),
  submissionId: new mongoose.Types.ObjectId(SUB),
  platform: 'bugcrowd',
  programName: 'Acme',
  title: 'Stored XSS in profile',
  severity: 'high',
  priority: 'P2',
  timeline: [{ at: AT, label: 'Hunt started' }, { at: AT, label: 'Publicly disclosed' }],
  disclosedAt: AT,
  publicUrl: 'https://bugcrowd.com/disclosures/123e4567-e89b-12d3-a456-426614174000',
  verifiedVia: 'bugcrowd_public_page',
  optedOut: false,
  hiddenByAdmin: false,
};

test('toPublicItem: valid row exact, junk fields coerce like the feed rows', () => {
  assert.deepEqual(toPublicItem(valid), {
    id: ID,
    credit: 'B0SS',
    platform: 'bugcrowd',
    platformName: 'Bugcrowd',
    program: 'Acme',
    title: 'Stored XSS in profile',
    severity: 'high',
    priority: 'P2',
    timeline: [
      { at: AT.toISOString(), label: 'Hunt started' },
      { at: AT.toISOString(), label: 'Publicly disclosed' },
    ],
    disclosedAt: AT.toISOString(),
    publicUrl: valid.publicUrl,
  });

  const junk = toPublicItem({
    _id: '../etc', platform: { p: 1 }, programName: { x: 1 }, title: ['x'],
    severity: 'critical ', priority: 'P0',
    timeline: 'nope', disclosedAt: 'zzzz', publicUrl: 'javascript:alert(1)',
  });
  assert.deepEqual(junk, {
    id: '', credit: 'B0SS', platform: null, platformName: undefined,
    program: '', title: '', severity: 'none', priority: 'P5',
    timeline: [], disclosedAt: null, publicUrl: null,
  });
  assert.equal(toPublicItem(null).id, '');
  // Junk priority derives from a real severity, never invents a higher one.
  assert.equal(toPublicItem({ ...valid, priority: { x: 1 } }).priority, 'P2');
  assert.equal(toPublicItem({ ...valid, severity: 'junk', priority: 'P1' }).priority, 'P1');
  // Prototype-named platform stays plain data.
  assert.equal(toPublicItem({ _id: 'x', platform: '__proto__' }).platform, null);
  assert.equal(toPublicItem({ _id: 'x', platform: '__proto__' }).platformName, undefined);
  // Only https public links leave the source; caps match the feed rows.
  assert.equal(toPublicItem({ ...valid, publicUrl: 'http://bugcrowd.com/x' }).publicUrl, null);
  assert.equal(toPublicItem({ ...valid, publicUrl: `https://x.example/${'a'.repeat(3000)}` }).publicUrl, null);
  assert.equal(toPublicItem({ ...valid, title: 't'.repeat(400) }).title.length, 300);
  assert.equal(toPublicItem({ ...valid, programName: 'p'.repeat(200) }).program.length, 120);
  const steps = toPublicItem({
    ...valid,
    timeline: [null, 'x', { at: 'junk', label: { x: 1 } }, { at: AT, label: 'ok' },
      ...Array.from({ length: 80 }, () => ({ at: AT, label: 'step' }))],
  }).timeline;
  assert.equal(steps.length, 50);
  assert.deepEqual(steps[0], { at: AT.toISOString(), label: 'ok' });
});

test('cursor: torn boundary ends paging, junk cursor date never reaches Mongo', () => {
  assert.equal(encodeFeedCursor(valid), `${AT.toISOString()}|${ID}`);
  assert.equal(encodeFeedCursor({ disclosedAt: 'junk', _id: ID }), null);
  assert.equal(encodeFeedCursor({ disclosedAt: AT, _id: '../etc' }), null);
  assert.equal(encodeFeedCursor(null), null);
  const junk = feedCursorFilter('2026-13-45T99:99:99Z');
  assert.ok(junk.disclosedAt.$lt instanceof Date);
  assert.ok(!Number.isNaN(junk.disclosedAt.$lt.getTime()));
  assert.equal(junk.disclosedAt.$lt.getTime(), 0);
});

test('admin/mine lists: flags real booleans only, verifiedVia closed set', async () => {
  const userId = new mongoose.Types.ObjectId();
  await DisclosedFinding.collection.insertMany([
    { ...valid, _id: new mongoose.Types.ObjectId(), submissionId: new mongoose.Types.ObjectId(), userId },
    {
      ...valid, _id: new mongoose.Types.ObjectId(), submissionId: '../etc', userId,
      title: { x: 1 }, platform: 'evil', severity: 'junk', priority: 'junk',
      timeline: 'nope', disclosedAt: 'junk', publicUrl: 'javascript:alert(1)',
      verifiedVia: 'trust-me', optedOut: 'yes', hiddenByAdmin: 1,
    },
  ]);
  const admin = await adminListFeed();
  assert.equal(admin.items.length, 2);
  const torn = admin.items.find((i) => i.title === '');
  assert.ok(torn);
  assert.equal(torn.platform, null);
  assert.equal(torn.verifiedVia, null);
  assert.equal(torn.optedOut, false);
  assert.equal(torn.hiddenByAdmin, false);
  assert.equal(torn.publicUrl, null);
  assert.equal(torn.disclosedAt, null);
  const good = admin.items.find((i) => i.title === valid.title);
  assert.equal(good.verifiedVia, 'bugcrowd_public_page');

  const mine = await listFeedForUser(userId);
  assert.equal(mine.mine.length, 2);
  for (const row of mine.mine) {
    assert.match(row.submissionId, /^[A-Za-z0-9_-]{0,80}$/);
    assert.equal(typeof row.optedOut, 'boolean');
    assert.equal(typeof row.hiddenByAdmin, 'boolean');
  }
  assert.equal(mine.mine.find((r) => r.title === '').submissionId, '');
});

test('junk fuzz: mapper never throws, never emits objects or unsafe ids/links', () => {
  const junkValues = [null, undefined, 0, 1, NaN, '', 'x', '../etc', {}, [], { x: 1 }, ['a'], true, 'P1', '__proto__'];
  let seed = 42;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = () => junkValues[Math.floor(rnd() * junkValues.length)];
  for (let i = 0; i < 3000; i += 1) {
    const out = toPublicItem({
      _id: pick(), platform: pick(), programName: pick(), title: pick(),
      severity: pick(), priority: pick(), timeline: pick(),
      disclosedAt: pick(), publicUrl: pick(),
    });
    assert.match(out.id, /^[A-Za-z0-9_-]{0,80}$/);
    assert.ok([null, 'hackerone', 'bugcrowd'].includes(out.platform));
    assert.ok(['critical', 'high', 'medium', 'low', 'none'].includes(out.severity));
    assert.ok(['P1', 'P2', 'P3', 'P4', 'P5'].includes(out.priority));
    assert.equal(typeof out.title, 'string');
    assert.ok(out.title.length <= 300);
    assert.equal(typeof out.program, 'string');
    assert.ok(out.program.length <= 120);
    assert.ok(Array.isArray(out.timeline) && out.timeline.length <= 50);
    for (const s of out.timeline) {
      assert.equal(typeof s.label, 'string');
      assert.ok(s.at === null || typeof s.at === 'string');
    }
    assert.ok(out.disclosedAt === null || !Number.isNaN(Date.parse(out.disclosedAt)));
    assert.ok(out.publicUrl === null || out.publicUrl.startsWith('https://'));
  }
});

test('teardown', async () => { await t.teardown(); });
