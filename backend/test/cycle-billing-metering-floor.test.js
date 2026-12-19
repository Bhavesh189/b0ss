/**
 * Cron cycle 2026-12-19 (backend): the credits-floor pipeline update in
 * recordUsage was passed to Mongoose without { updatePipeline: true }, so
 * it threw on EVERY paid call. The never-throw catch swallowed it before
 * the counters/event were written: paid tokens were never deducted, the
 * free allowance never drained (out-of-tokens gate never fired) and paid
 * calls vanished from Admin usage. billing.test.js caught it as three
 * failures (402 gate, reasoning deduction, estimate charge).
 * Also: a non-finite token count (Infinity/NaN from a malformed provider
 * payload) must not poison the deduction and lose the whole record.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.FREE_MONTHLY_TOKENS = '1000';
process.env.GUEST_MESSAGE_LIMIT = '0';
process.env.TEST_SIGNUP_CREDITS = '0';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { User } = await import('../src/db/models/account.js');
const { UsageEvent, UsageCounter } = await import('../src/db/models/billing.js');
const { recordUsage, monthlyFreeLeft } = await import('../src/services/metering.js');

const creditsOf = async (id) => (await User.findById(id).lean()).credits;

test('paid call deducts credits, drains free allowance, writes counter + event', async () => {
  const u = await t.signup('Meter Paid');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 500 } });
  const out = await recordUsage({ userId: u.user.id, model: 'mock-model', promptTokens: 900, completionTokens: 200 });
  assert.deepEqual([out.freeTokens, out.paidTokens], [1000, 100]);
  assert.equal(await creditsOf(u.user.id), 400);
  assert.equal(await monthlyFreeLeft(u.user.id), 0, 'free allowance drained');
  const counter = await UsageCounter.findOne({ userId: u.user.id, period: { $regex: /^m:/ } }).lean();
  assert.equal(counter.freeTokens, 1000);
  assert.equal(counter.calls, 1);
  const events = await UsageEvent.find({ userId: u.user.id }).lean();
  assert.equal(events.length, 1);
  assert.equal(events[0].paidTokens, 100);
});

test('deduction floors at zero and parallel paid calls never go negative', async () => {
  const u = await t.signup('Meter Floor');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 250 } });
  // Drain the free allowance first so every token below is paid.
  await recordUsage({ userId: u.user.id, model: 'mock-model', promptTokens: 1000, completionTokens: 0 });
  await Promise.all([
    recordUsage({ userId: u.user.id, model: 'mock-model', promptTokens: 200, completionTokens: 0 }),
    recordUsage({ userId: u.user.id, model: 'mock-model', promptTokens: 200, completionTokens: 0 }),
    recordUsage({ userId: u.user.id, model: 'mock-model', promptTokens: 10_000, completionTokens: 0 }),
  ]);
  assert.equal(await creditsOf(u.user.id), 0, 'floored, never negative');
  assert.equal(await UsageEvent.countDocuments({ userId: u.user.id }), 4, 'every call still recorded');
});

test('missing usage charges the estimate from the balance', async () => {
  const u = await t.signup('Meter Estimate');
  await recordUsage({ userId: u.user.id, model: 'mock-model', promptTokens: 1000, completionTokens: 0 });
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 1000 } });
  const out = await recordUsage({ userId: u.user.id, model: 'mock-model', usageReported: false, estimatedTokens: 300 });
  assert.equal(out.paidTokens, 300);
  assert.equal(await creditsOf(u.user.id), 700);
});

test('non-finite / absurd token counts cannot lose the record', async () => {
  const u = await t.signup('Meter Poison');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 100 } });
  const out = await recordUsage({
    userId: u.user.id, model: 'mock-model',
    promptTokens: Infinity, completionTokens: NaN, cachedTokens: 'junk', reasoningTokens: -5,
  });
  assert.ok(out, 'record survives poisoned counts');
  assert.equal(out.tokens, 0);
  const est = await recordUsage({ userId: u.user.id, model: 'mock-model', usageReported: false, estimatedTokens: Infinity });
  assert.ok(est, 'poisoned estimate survives');
  assert.equal(est.paidTokens, 0);
  assert.equal(await creditsOf(u.user.id), 100, 'nothing bogus deducted');
  assert.equal(await UsageEvent.countDocuments({ userId: u.user.id }), 2);
});

test('teardown', async () => {
  await t.teardown();
});
