/**
 * Cycles L/M/N backend legs (2026-12-17 night):
 * L — idle gate fails closed: a chatBusy storage error must refuse
 *     scope-apply / recovery, never read as "idle".
 * N — Feed cursor carries disclosedAt+_id: items sharing the page
 *     boundary timestamp are not skipped; exactly-full final page
 *     hands out no cursor.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { teardown } = t;
const { assertChatIdle } = await import('../src/services/huntActions.js');
const { listPublicFeed, encodeFeedCursor, feedCursorFilter } = await import('../src/services/showcase.js');
const { DisclosedFinding } = await import('../src/db/models/ops.js');
const { mongoose } = await import('../src/db/mongo.js');

test('L: idle gate — busy refuses, error refuses (fail-closed), idle passes', async () => {
  await assertChatIdle('u', 'c', 'running', async () => false);
  await assert.rejects(
    assertChatIdle('u', 'c', 'running msg', async () => true),
    (e) => e.code === 'hunt_running' && /running msg/.test(e.message),
  );
  await assert.rejects(
    assertChatIdle('u', 'c', 'running msg', async () => { throw new Error('db hiccup'); }),
    (e) => e.code === 'hunt_state_unknown',
  );
});

test('N: feed cursor filter shapes', () => {
  assert.deepEqual(feedCursorFilter(null), {});
  const bare = feedCursorFilter('2026-12-01T00:00:00.000Z');
  assert.equal(bare.disclosedAt.$lt.toISOString(), '2026-12-01T00:00:00.000Z');
  const id = 'a'.repeat(24);
  const composite = feedCursorFilter(`2026-12-01T00:00:00.000Z|${id}`);
  assert.equal(composite.$or[1]._id.$lt, id);
  assert.equal(encodeFeedCursor({ disclosedAt: new Date('2026-12-01T00:00:00Z'), _id: id }),
    `2026-12-01T00:00:00.000Z|${id}`);
});

test('N: same-timestamp items survive paging; no empty-page cursor', async () => {
  const at = new Date('2026-12-10T12:00:00.000Z');
  const mk = (title, disclosedAt) => ({
    submissionId: new mongoose.Types.ObjectId(),
    userId: new mongoose.Types.ObjectId(),
    platform: 'bugcrowd', programName: 'Acme', title,
    severity: 'high', priority: 'P2', disclosedAt,
    publicUrl: 'https://bugcrowd.com/disclosures/x', verifiedVia: 'bugcrowd_public_page',
  });
  await DisclosedFinding.create([
    mk('tie-1', at), mk('tie-2', at), mk('tie-3', at),
    mk('older', new Date('2026-12-09T12:00:00.000Z')),
  ]);
  const seen = [];
  let cursor;
  for (let page = 0; page < 5; page += 1) {
    const out = await listPublicFeed({ limit: 2, before: cursor });
    seen.push(...out.items.map((i) => i.title));
    cursor = out.nextCursor;
    if (!cursor) break;
  }
  assert.equal(cursor, null);
  assert.deepEqual([...seen].sort(), ['older', 'tie-1', 'tie-2', 'tie-3']);
  assert.equal(new Set(seen).size, 4, 'no duplicates across pages');
  // Exactly-full single page: no cursor to an empty page.
  const all = await listPublicFeed({ limit: 4 });
  assert.equal(all.items.length, 4);
  assert.equal(all.nextCursor, null);
});

test('teardown', async () => { await teardown(); });
