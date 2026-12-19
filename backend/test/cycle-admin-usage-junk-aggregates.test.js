/**
 * Non-stop cycle — backend Admin Usage aggregates must read junk-safe at
 * source. The frontend coerces before render, but getAdminUsage /
 * usagePerUser / adminUsageCsv passed stored aggregates raw: a torn
 * UsageEvent/Topup/counter row (NaN/Infinity/negative/huge sums, object
 * model/currency/packId/name/email, junk lastAt date, string isGuest)
 * printed fake money, sent objects to clients, threw in toISOString /
 * toFixed and 500'd the whole tab + CSV, and models/packs lists were
 * unbounded. Mappers now apply the frontend caps/closed sets at source;
 * valid rows keep exact shapes. Zero confirmed bugs; no hunt run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { User } = await import('../src/db/models/account.js');
const { UsageEvent, UsageCounter } = await import('../src/db/models/billing.js');
const { Topup } = await import('../src/db/models/ops.js');
const { getAdminUsage, usagePerUser, adminUsageCsv } = await import('../src/services/metering.js');

const now = new Date();
const oid = () => new mongoose.Types.ObjectId();
// Raw inserts bypass Mongoose casting, like a torn/legacy stored row.
const rawEvent = (doc) => UsageEvent.collection.insertOne({ createdAt: now, updatedAt: now, ...doc });
const rawTopup = (doc) => Topup.collection.insertOne({ createdAt: now, updatedAt: now, status: 'succeeded', ...doc });

test('valid usage payload keeps exact figures', async () => {
  const u = await t.signup('Usage Valid');
  await rawEvent({
    userId: new mongoose.Types.ObjectId(u.user.id), model: 'mock-model', route: 'direct',
    promptTokens: 1000, cachedTokens: 100, completionTokens: 200, reasoningTokens: 50,
    tokens: 1200, costUsd: 0.0123, usageReported: true,
  });
  await rawTopup({
    userId: new mongoose.Types.ObjectId(u.user.id), packId: 'starter',
    amount: { amount: 49900, currency: 'INR' }, credits: 100000, providerOrderId: 'B0SS-VALID1',
  });
  const out = await getAdminUsage({ days: 30 });
  const mine = out.users.find((r) => r.userId === u.user.id);
  assert.equal(mine.name, 'Usage Valid');
  assert.equal(mine.tokens, 1200);
  assert.equal(mine.costUsd, 0.0123);
  assert.equal(mine.revenueMinor, 49900);
  assert.ok(Number.isFinite(mine.profitInr));
  assert.deepEqual(out.models.find((m) => m.model === 'mock-model')?.tokens, 1200);
  assert.deepEqual(out.revenue.thisMonth.find((r) => r.currency === 'INR'),
    { currency: 'INR', amount: 49900, tokensSold: 100000, purchases: 1 });
  assert.deepEqual(out.revenue.packs.find((p) => p.packId === 'starter'),
    { packId: 'starter', purchases: 1, amount: 49900 });
  assert.equal(out.topUsers[0].userId, u.user.id);
  assert.equal(out.topUsers[0].tokens, 1200);
  const csv = await adminUsageCsv({ days: 30 });
  assert.match(csv, /Usage Valid/);
  assert.match(csv, /0\.0123/);
});

test('junk aggregates never pose as money, crash, or leak objects', async () => {
  const junkUser = oid();
  await User.collection.insertOne({
    _id: junkUser, name: { x: 1 }, email: { x: 1 }, googleEmail: ['admin@example.com'], googleSub: { x: 1 }, isGuest: 'yes',
    credits: NaN, createdAt: now, updatedAt: now,
  });
  // NaN/Infinity/negative/huge sums, object model/route, junk lastAt.
  await rawEvent({
    userId: junkUser, model: { x: 1 }, route: { x: 1 }, promptTokens: Infinity,
    completionTokens: -5, tokens: NaN, costUsd: Infinity, usageReported: true,
  });
  await rawEvent({
    userId: junkUser, model: 'x'.repeat(500), route: 'relay', promptTokens: 1e30,
    completionTokens: 3.9, tokens: -100, costUsd: -50, usageReported: false,
    createdAt: 'not-a-date',
  });
  await rawTopup({
    userId: junkUser, packId: { x: 1 }, amount: { amount: Infinity, currency: { x: 1 } },
    credits: NaN, providerOrderId: 'B0SS-JUNK01',
  });
  await rawTopup({
    userId: junkUser, packId: 'p'.repeat(200), amount: { amount: -100, currency: 'inr' },
    credits: -5, providerOrderId: 'B0SS-JUNK02',
  });
  // Torn platform counter for this month.
  const month = `m:${now.toISOString().slice(0, 7)}`;
  await UsageCounter.collection.insertOne({
    userId: null, period: month, tokens: NaN, costUsd: Infinity, calls: -3, createdAt: now, updatedAt: now,
  });

  const out = await getAdminUsage({ days: 30 });
  const json = JSON.stringify(out); // must not throw, no NaN/Infinity tokens
  assert.ok(!/NaN|Infinity/.test(json));
  assert.deepEqual(out.spend, { usd: 0, tokens: 0, calls: 0 });
  assert.ok(out.budget.percentUsed === null || (out.budget.percentUsed >= 0 && out.budget.percentUsed <= 100));
  for (const m of out.models) {
    assert.equal(typeof m.model, 'string');
    assert.ok(m.model.length <= 120);
    assert.ok(Number.isFinite(m.costUsd) && m.costUsd >= 0);
    assert.ok(Number.isInteger(m.tokens) && m.tokens >= 0 && m.tokens <= 1e12);
    assert.ok(m.lastAt === null || !Number.isNaN(Date.parse(m.lastAt)));
  }
  for (const r of out.revenue.thisMonth) {
    assert.equal(typeof r.currency, 'string');
    assert.ok(r.currency.length <= 3);
    assert.ok(Number.isFinite(r.amount) && r.amount >= 0);
  }
  for (const p of out.revenue.packs) {
    assert.equal(typeof p.packId, 'string');
    assert.ok(p.packId.length <= 60);
    assert.ok(Number.isFinite(p.amount) && p.amount >= 0);
  }
  const mine = out.users.find((r) => r.userId === String(junkUser));
  assert.equal(mine.name, '');
  assert.equal(mine.email, null);
  assert.equal(mine.isGuest, false, 'string isGuest never fabricates guest');
  assert.equal(mine.isAdmin, false, 'array googleEmail never fabricates admin');
  assert.equal(mine.balance, 0);
  assert.equal(mine.costUsd, 0);
  assert.ok(Number.isFinite(mine.profitInr) && Math.abs(mine.profitInr) <= 1e9);
  for (const d of out.daily) {
    assert.ok(Number.isFinite(d.costUsd) && d.costUsd >= 0);
    assert.ok(Number.isFinite(d.revenueMinor) && d.revenueMinor >= 0);
  }
  assert.ok(Number.isFinite(out.profit.inrPerUsd) && out.profit.inrPerUsd > 0);
  for (const k of ['month', 'window', 'allTime']) {
    assert.ok(Number.isFinite(out.profit[k].profitInr));
    assert.ok(out.profit[k].marginPercent === null || Math.abs(out.profit[k].marginPercent) <= 100000);
  }
  assert.ok(out.routing.relayPercent === null || (out.routing.relayPercent >= 0 && out.routing.relayPercent <= 100));

  const rows = await usagePerUser({ since: null });
  for (const r of rows) {
    assert.equal(typeof r.name, 'string');
    assert.ok(r.lastAt === null || !Number.isNaN(Date.parse(r.lastAt)));
  }
  const csv = await adminUsageCsv({ days: 30 }); // Infinity.toFixed used to throw
  assert.ok(!/NaN|Infinity|\[object/.test(csv));
});

test('models/packs/revenue lists bounded, junk days/limit clamped', async () => {
  const docs = [];
  for (let i = 0; i < 130; i += 1) {
    docs.push({
      userId: null, model: `model-${i}`, route: 'direct', tokens: 1, costUsd: 0.001,
      promptTokens: 1, completionTokens: 0, usageReported: true, createdAt: now, updatedAt: now,
    });
  }
  await UsageEvent.collection.insertMany(docs);
  const topups = [];
  for (let i = 0; i < 130; i += 1) {
    topups.push({
      userId: oid(), packId: `pack-${i}`, amount: { amount: 100, currency: `C${i}` },
      credits: 1, providerOrderId: `B0SS-BOUND${i}`, status: 'succeeded', createdAt: now, updatedAt: now,
    });
  }
  await Topup.collection.insertMany(topups);
  const out = await getAdminUsage({ days: 'junk' });
  assert.ok(out.models.length <= 100, `models ${out.models.length}`);
  assert.ok(out.revenue.packs.length <= 100, `packs ${out.revenue.packs.length}`);
  assert.ok(out.revenue.thisMonth.length <= 20, `revenue ${out.revenue.thisMonth.length}`);
  assert.ok(out.daily.length >= 1 && out.daily.length <= 366);
  const huge = await getAdminUsage({ days: 1e9 });
  assert.ok(huge.daily.length <= 366);
  assert.ok((await usagePerUser({ limit: 'junk' })).length <= 500);
});

test('teardown', async () => { await t.teardown(); });
