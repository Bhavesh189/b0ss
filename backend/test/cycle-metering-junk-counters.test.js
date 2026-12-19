/**
 * Non-stop cycle — metering counters trusted stored shapes raw. A junk
 * freeTokens counter made freeRemaining NaN, and NaN <= 0 is false, so
 * assertWithinBudget waved a zero-balance user through; a string tokens
 * counter concatenated into the usage percent pool; object credits read
 * as a NaN balance (JSON null, the unlimited signal); and a junk hunt
 * lastAt threw on .toISOString(), killing the whole Usage view. Junk
 * now fails closed at the source: no fabricated free allowance, paid
 * balance or lifetime headroom, and display numbers stay real numbers.
 * Valid rows stay exact.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.PLATFORM_MODE_DEFAULT = 'production';
process.env.FREE_MONTHLY_TOKENS = '1000';

const { User } = await import('../src/db/models/account.js');
const { UsageEvent, UsageCounter } = await import('../src/db/models/billing.js');
const { getTokenUsage, monthlyFreeLeft, freeTokensUsedAllTime, dayKey, monthKey } =
  await import('../src/services/metering.js');
const { tokenCapFor } = await import('../src/services/abuse.js');

const ID = '0123456789abcdef01234567';
let userRow;
let counters;
let aggregates;

User.findById = () => ({ lean: async () => userRow });
UsageCounter.findOne = ({ period }) => ({ lean: async () => counters[period] ?? null });
UsageEvent.aggregate = async (pipeline) => {
  const s = JSON.stringify(pipeline);
  if (s.includes('$dateToString')) return aggregates.daily;
  if (s.includes('lastAt')) return aggregates.hunts;
  return aggregates.monthCost;
};

const today = new Date().toISOString().slice(0, 10);

function validFixture() {
  userRow = { _id: ID, email: 'a@example.com', credits: 500, isGuest: false };
  counters = {
    [monthKey()]: { freeTokens: 200, tokens: 300 },
    [dayKey()]: { tokens: 50 },
    all: { freeTokens: 200 },
  };
  aggregates = {
    daily: [{ _id: today, tokens: 50, costUsd: 0.01 }],
    hunts: [{ _id: 'chat1', tokens: 120, costUsd: 0.123456, lastAt: new Date('2026-12-19T10:00:00.000Z') }],
    monthCost: [{ _id: null, costUsd: 0.5 }],
  };
}

test('valid rows stay exact', async () => {
  validFixture();
  const u = await getTokenUsage(ID);
  assert.equal(u.balance, 500);
  assert.deepEqual(u.free, { monthly: 1000, used: 200, remaining: 800 });
  assert.equal(u.usedThisMonth, 300);
  assert.equal(u.usedToday, 50);
  assert.equal(u.available, 1300);
  assert.equal(u.percentUsed, 18.8);
  assert.equal(u.costThisMonth, 0.5);
  assert.deepEqual(u.hunts, [
    { chatId: 'chat1', tokens: 120, costUsd: 0.1235, lastAt: '2026-12-19T10:00:00.000Z' },
  ]);
  assert.equal(u.daily.at(-1).tokens, 50);
  assert.equal(await monthlyFreeLeft(ID), 800);
  assert.equal(await freeTokensUsedAllTime(ID), 200);
});

test('junk counters fail closed, never NaN or concatenation', async () => {
  validFixture();
  userRow = { ...userRow, credits: {} };
  counters = {
    [monthKey()]: { freeTokens: {}, tokens: '300' },
    [dayKey()]: { tokens: [] },
    all: { freeTokens: '999999' },
  };
  const u = await getTokenUsage(ID);
  assert.equal(u.balance, 0, 'object credits is not a balance');
  assert.equal(u.free.remaining, 0, 'junk freeTokens grants no fresh allowance');
  assert.equal(u.usedThisMonth, 0);
  assert.equal(u.usedToday, 0);
  assert.equal(u.available, 0);
  assert.ok(Number.isFinite(u.percentUsed));
  assert.equal(await monthlyFreeLeft(ID), 0);
  assert.ok((await freeTokensUsedAllTime(ID)) >= 50000, 'junk lifetime counter leaves no headroom');
  assert.equal(u.caps.lifetime.remaining, 0);
  assert.ok(Number.isFinite(u.caps.lifetime.used), 'lifetime used stays a JSON number');
});

test('string credits never fabricate a paid user for the lifetime cap', () => {
  assert.equal(tokenCapFor({ credits: 500, isGuest: false }), null);
  assert.ok(tokenCapFor({ credits: '500', isGuest: false }) > 0);
  assert.ok(tokenCapFor({ credits: {}, isGuest: false }) > 0);
});

test('junk hunt rows cannot crash the usage view', async () => {
  validFixture();
  aggregates.hunts = [
    { _id: 'chat1', tokens: '120', costUsd: {}, lastAt: 'junk' },
    { _id: { evil: 1 }, tokens: 5, costUsd: 0.1, lastAt: new Date() },
    { _id: 'chat2', tokens: 7, costUsd: 0.2, lastAt: '2026-12-18T09:00:00.000Z' },
  ];
  const u = await getTokenUsage(ID);
  assert.deepEqual(u.hunts, [
    { chatId: 'chat1', tokens: 0, costUsd: 0, lastAt: null },
    { chatId: 'chat2', tokens: 7, costUsd: 0.2, lastAt: '2026-12-18T09:00:00.000Z' },
  ]);
});

test('negative counters clamp instead of inflating the allowance', async () => {
  validFixture();
  counters[monthKey()] = { freeTokens: -500, tokens: -10 };
  assert.equal(await monthlyFreeLeft(ID), 1000);
  const u = await getTokenUsage(ID);
  assert.equal(u.free.used, 0);
  assert.equal(u.usedThisMonth, 0);
});
