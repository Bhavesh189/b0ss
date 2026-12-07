/**
 * Cost dashboard (round 0505, builder B): getTokenUsage carries real $.
 *  - daily aggregates carry costUsd per day
 *  - hunts aggregates carry costUsd per hunt
 *  - costThisMonth sums this month's UsageEvent costUsd only
 * Events are seeded directly with known costUsd values (no LLM, no spend);
 * the 40-day-old event must not leak into any of the three.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PAYMENT_PROVIDER = 'manual_upi';
process.env.UPI_ID = 'boss-test@ibl';
process.env.FREE_MONTHLY_TOKENS = '1000';
process.env.GUEST_MESSAGE_LIMIT = '0';
process.env.TEST_SIGNUP_CREDITS = '0';
process.env.ADMIN_EMAILS = 'boss-admin@example.com';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { signup } = t;
const { UsageEvent } = await import('../src/db/models/billing.js');
const { getTokenUsage } = await import('../src/services/metering.js');

let alice;

test('setup', async () => {
  alice = await signup('Alice');
});

test('daily, hunts and costThisMonth carry costUsd from seeded events', async () => {
  const now = new Date();
  const old = new Date(now.getTime() - 40 * 24 * 3600 * 1000);
  const uid = alice.user.id;
  await UsageEvent.create([
    { userId: uid, chatId: 'chat-a', model: 'mock-model', tokens: 1000, promptTokens: 1000, completionTokens: 0, costUsd: 0.0123, createdAt: now },
    { userId: uid, chatId: 'chat-a', model: 'mock-model', tokens: 500, promptTokens: 500, completionTokens: 0, costUsd: 0.0045, createdAt: now },
    { userId: uid, chatId: 'chat-b', model: 'mock-model', tokens: 2000, promptTokens: 1000, completionTokens: 1000, costUsd: 0.5, createdAt: now },
    // Last month: must not appear in daily, hunts or costThisMonth.
    { userId: uid, chatId: 'chat-c', model: 'mock-model', tokens: 9999, promptTokens: 9999, completionTokens: 0, costUsd: 9.99, createdAt: old },
  ]);

  const usage = await getTokenUsage(uid);

  // Existing shape is untouched.
  assert.equal(usage.daily.length, 30);
  assert.equal(typeof usage.usedThisMonth, 'number');
  assert.equal(typeof usage.percentUsed, 'number');

  // Month total: only this month's events (0.0123 + 0.0045 + 0.5).
  assert.equal(usage.costThisMonth, 0.5168);

  // Today: all three of this month's events, summed; no other day has cost.
  const today = now.toISOString().slice(0, 10);
  const todayRow = usage.daily.find((d) => d.date === today);
  assert.equal(todayRow.tokens, 3500);
  assert.equal(todayRow.costUsd, 0.5168);
  assert.ok(usage.daily.filter((d) => d.date !== today).every((d) => d.costUsd === 0));
  assert.ok(usage.daily.every((d) => typeof d.costUsd === 'number'));

  // Per hunt: chat-a sums its two events, chat-b its one; chat-c is out of range.
  assert.equal(usage.hunts.length, 2);
  const byChat = new Map(usage.hunts.map((h) => [h.chatId, h]));
  assert.equal(byChat.get('chat-a').tokens, 1500);
  assert.equal(byChat.get('chat-a').costUsd, 0.0168);
  assert.equal(byChat.get('chat-b').tokens, 2000);
  assert.equal(byChat.get('chat-b').costUsd, 0.5);
  assert.equal(byChat.has('chat-c'), false);
});

test('a user with no usage reports zero cost, not nulls', async () => {
  const bob = await signup('Bob');
  const usage = await getTokenUsage(bob.user.id);
  assert.equal(usage.costThisMonth, 0);
  assert.ok(usage.daily.every((d) => d.tokens === 0 && d.costUsd === 0));
  assert.deepEqual(usage.hunts, []);
});

test('teardown', async () => {
  await t.teardown();
});
