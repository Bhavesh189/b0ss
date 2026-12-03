/**
 * Spending control + token packs.
 *  - every AI call is metered from the provider's own token counts
 *  - free allowance first, then purchased tokens; out of tokens -> 402 budget_exceeded (not a logout)
 *  - daily cap and platform USD budget stop spending
 *  - manual UPI: order + UPI link (only the UPI ID, exact amount), UTR submit -> pending,
 *    duplicate UTRs refused, India-only, admin approve credits exactly once, reject notifies
 *  - admin usage API is admin-only
 */
import test from 'node:test';
import assert from 'node:assert/strict';
// No payment gateway: payments are manual UPI approved by an admin.
process.env.PAYMENT_PROVIDER = 'manual_upi';
process.env.UPI_ID = 'boss-test@ibl';
process.env.FREE_MONTHLY_TOKENS = '1000';
// The wallet itself is under test: no free message, no starting balance.
process.env.GUEST_MESSAGE_LIMIT = '0';
process.env.TEST_SIGNUP_CREDITS = '0';
process.env.ADMIN_EMAILS = 'boss-admin@example.com';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup } = t;
const { reloadConfig } = await import('../src/config/env.js');
const { User } = await import('../src/db/models/account.js');
const { UsageEvent, UsageCounter } = await import('../src/db/models/billing.js');
const { recordUsage, assertWithinBudget, monthKey } = await import('../src/services/metering.js');

let alice;

test('setup', async () => {
  alice = await signup('Alice');
});

test('a hunt turn is metered with the provider-reported tokens and model', async () => {
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'metering' });
  const events = await t.readStream(`/v1/chats/${chat.body.id}/messages`, alice.token, { body: { content: 'hello there' } });
  assert.ok(events.some((e) => e.type === 'done'), JSON.stringify(events.map((e) => e.type)));
  const rows = await UsageEvent.find({ userId: alice.user.id }).lean();
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((r) => r.model === 'mock-model' && r.tokens === r.promptTokens + r.completionTokens));
  // The usage counter is written right after the stream's done event: allow it a moment.
  let usage;
  for (let i = 0; i < 20; i += 1) {
    usage = await request.get('/v1/me/usage').set(auth(alice.token));
    if (usage.body?.tokens?.usedThisMonth > 0 || usage.body?.tokens?.free?.used > 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(usage.status, 200);
  // The streamed turn has no provider usage, so it is charged by estimate (free.used);
  // provider-reported tokens (usedThisMonth) come from the follow-up memory call when
  // the tiny 1000-token test allowance still has room for it.
  assert.ok(usage.body.tokens.usedThisMonth > 0 || usage.body.tokens.free.used > 0);
  assert.equal(usage.body.tokens.free.monthly, 1000);
  assert.equal(usage.body.tokens.daily.length, 30);
  assert.equal(usage.body.tokens.hunts[0].chatId, chat.body.id);
  assert.equal(usage.body.tokens.hunts[0].title, 'metering');
});

test('out of tokens -> 402 recharge_required with a recharge action; the session stays valid', async () => {
  const bob = await signup('Bob');
  // Use up the free allowance.
  await recordUsage({ userId: bob.user.id, model: 'mock-model', promptTokens: 900, completionTokens: 200 });
  const chat = await request.post('/v1/chats').set(auth(bob.token)).send({ title: 'broke' });
  const res = await request.post(`/v1/chats/${chat.body.id}/messages`).set(auth(bob.token)).send({ content: 'hi' });
  assert.equal(res.status, 402);
  assert.equal(res.body.error.code, 'recharge_required');
  assert.equal(res.body.error.details.action, 'recharge');
  const me = await request.get('/v1/me').set(auth(bob.token));
  assert.equal(me.status, 200, 'still signed in');
  // Bought tokens are spent after the free allowance.
  await User.updateOne({ _id: bob.user.id }, { $set: { credits: 500 } });
  await assertWithinBudget(bob.user.id);
  await recordUsage({ userId: bob.user.id, model: 'mock-model', promptTokens: 300, completionTokens: 0 });
  assert.equal((await User.findById(bob.user.id).lean()).credits, 200);
});

test('daily cap and platform budget are hard stops', async () => {
  const carol = await signup('Carol');
  await User.updateOne({ _id: carol.user.id }, { $set: { credits: 10_000_000 } });
  process.env.USER_DAILY_TOKEN_CAP = '5000';
  reloadConfig();
  await recordUsage({ userId: carol.user.id, model: 'mock-model', promptTokens: 5000, completionTokens: 1 });
  await assert.rejects(assertWithinBudget(carol.user.id), (e) => e.code === 'budget_exceeded' && e.details.reason === 'daily_cap');
  process.env.USER_DAILY_TOKEN_CAP = '0';
  process.env.PLATFORM_MONTHLY_BUDGET_USD = '0.000001';
  reloadConfig();
  await assert.rejects(assertWithinBudget(carol.user.id), (e) => e.details.reason === 'platform_budget');
  process.env.PLATFORM_MONTHLY_BUDGET_USD = '10';
  reloadConfig();
  await assertWithinBudget(carol.user.id);
});

test('wallet lists packs with manual UPI and approximate FX rates', async () => {
  const wallet = await request.get('/v1/wallet').set(auth(alice.token));
  assert.equal(wallet.status, 200);
  assert.equal(wallet.body.paymentsAvailable, true);
  assert.equal(wallet.body.provider, 'manual_upi');
  assert.deepEqual(wallet.body.paymentRegions, ['IN']);
  assert.ok(wallet.body.packs.length >= 3);
  assert.equal(wallet.body.fx.base, 'INR');
  assert.ok(wallet.body.fx.rates.USD > 0);
  assert.ok(!JSON.stringify(wallet.body).includes('boss-test@ibl'), 'UPI ID only appears on an order');
});

test('manual UPI: India-only order, UTR -> pending, duplicate refused, admin approve credits once', async () => {
  const wallet = await request.get('/v1/wallet').set(auth(alice.token));
  const pack = wallet.body.packs[1];
  // Client can't pick its own amount.
  const forged = await request.post('/v1/wallet/topups').set(auth(alice.token)).send({ packId: pack.id, region: 'IN', amount: 1 });
  assert.equal(forged.status, 400);
  // Outside India: polite "coming soon", no order.
  const abroad = await request.post('/v1/wallet/topups').set(auth(alice.token)).send({ packId: pack.id, region: 'US' });
  assert.equal(abroad.status, 403);
  assert.equal(abroad.body.error.code, 'region_unavailable');

  const res = await request.post('/v1/wallet/topups').set(auth(alice.token)).send({ packId: pack.id, region: 'IN' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.provider, 'manual_upi');
  assert.equal(res.body.status, 'awaiting_payment');
  assert.equal(res.body.upiId, 'boss-test@ibl');
  assert.match(res.body.paymentId, /^PAY-[A-Z2-9]{6}$/);
  assert.equal(res.body.orderRef, res.body.paymentId);
  const link = new URL(res.body.upiLink.replace('upi://pay?', 'https://x/?'));
  assert.ok(res.body.upiLink.startsWith('upi://pay?pa=boss-test@ibl&'), res.body.upiLink);
  assert.equal(link.searchParams.get('am'), (pack.price.amount / 100).toFixed(2));
  assert.equal(link.searchParams.get('cu'), 'INR');
  assert.equal(link.searchParams.get('pn'), 'B0SS');
  assert.equal(link.searchParams.get('tn'), `B0SS ${res.body.paymentId}`);
  // Buy tapped twice -> same open order.
  const again = await request.post('/v1/wallet/topups').set(auth(alice.token)).send({ packId: pack.id, region: 'IN' });
  assert.equal(again.body.topupId, res.body.topupId);

  const before = (await User.findById(alice.user.id).lean()).credits;
  const bad = await request.post(`/v1/wallet/topups/${res.body.topupId}/submit`).set(auth(alice.token)).send({ utr: '12345' });
  assert.equal(bad.status, 400);
  const sent = await request.post(`/v1/wallet/topups/${res.body.topupId}/submit`).set(auth(alice.token)).send({ utr: '4321 0987 6543' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.status, 'pending_review');
  assert.equal(sent.body.utr, '432109876543');
  assert.match(sent.body.message, /verified within 24 hours/);
  assert.equal((await User.findById(alice.user.id).lean()).credits, before, 'nothing credited before an admin approves');
  const twice = await request.post(`/v1/wallet/topups/${res.body.topupId}/submit`).set(auth(alice.token)).send({ utr: '432109876544' });
  assert.equal(twice.status, 409);

  // Another user can't reuse the same UTR.
  const eve = await signup('Eve');
  const eveOrder = await request.post('/v1/wallet/topups').set(auth(eve.token)).send({ packId: pack.id, region: 'IN' });
  const dup = await request.post(`/v1/wallet/topups/${eveOrder.body.topupId}/submit`).set(auth(eve.token)).send({ utr: '432109876543' });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'duplicate_utr');
  // ...and can't submit someone else's order.
  const foreign = await request.post(`/v1/wallet/topups/${res.body.topupId}/submit`).set(auth(eve.token)).send({ utr: '111122223333' });
  assert.equal(foreign.status, 404);

  // Non-admins can't see or approve payments.
  assert.equal((await request.get('/v1/admin/payments').set(auth(alice.token))).status, 403);
  assert.equal((await request.post(`/v1/admin/payments/${res.body.topupId}/approve`).set(auth(alice.token))).status, 403);

  const admin = await t.signupAdmin('Pay Admin', 'boss-admin@example.com');
  const list = await request.get('/v1/admin/payments?status=pending').set(auth(admin.token));
  assert.equal(list.status, 200);
  const row = list.body.items.find((i) => i.id === res.body.topupId);
  assert.equal(row.utr, '432109876543');
  assert.equal(row.amount.amount, pack.price.amount);
  assert.equal(row.user.id, alice.user.id);
  assert.equal(row.paymentId, res.body.paymentId);
  assert.equal(row.tokens, pack.tokens);
  assert.ok(row.packName && row.submittedAt && row.user.email && row.user.name);
  assert.ok(list.body.counts.pending >= 1);
  // Search by Payment ID, UTR, email: finds the row in any status; nonsense finds nothing.
  for (const q of [res.body.paymentId, res.body.paymentId.toLowerCase(), '432109876543', alice.user.email, alice.user.id]) {
    const found = await request.get(`/v1/admin/payments?q=${encodeURIComponent(q)}`).set(auth(admin.token));
    assert.equal(found.status, 200);
    assert.ok(found.body.items.some((i) => i.id === res.body.topupId), `search ${q}`);
  }
  const none = await request.get('/v1/admin/payments?q=PAY-ZZZZZZ.*').set(auth(admin.token));
  assert.equal(none.body.items.length, 0, 'regex characters are literal');
  // The user's wallet history shows the Payment ID while it waits.
  const pendingTx = await request.get('/v1/wallet/transactions').set(auth(alice.token));
  assert.equal(pendingTx.body.items[0].paymentId, res.body.paymentId);

  const [a1, a2] = await Promise.all([
    request.post(`/v1/admin/payments/${res.body.topupId}/approve`).set(auth(admin.token)),
    request.post(`/v1/admin/payments/${res.body.topupId}/approve`).set(auth(admin.token)),
  ]);
  assert.deepEqual([a1.status, a2.status].sort(), [200, 409]);
  assert.equal((await User.findById(alice.user.id).lean()).credits, before + pack.tokens, 'credited exactly once');
  const status = await request.get(`/v1/wallet/topups/${res.body.topupId}`).set(auth(alice.token));
  assert.equal(status.body.status, 'succeeded');
  const tx = await request.get('/v1/wallet/transactions').set(auth(alice.token));
  assert.equal(tx.body.items[0].tokens, pack.tokens);
  assert.equal(tx.body.items[0].status, 'succeeded');
  assert.equal(tx.body.items[0].paymentId, res.body.paymentId);
  // Approved rows still show up when searched by Payment ID.
  const after = await request.get(`/v1/admin/payments?q=${res.body.paymentId}`).set(auth(admin.token));
  assert.equal(after.body.items[0].status, 'succeeded');
  const notes = await request.get('/v1/notifications').set(auth(alice.token));
  assert.ok(notes.body.items.some((n) => /tokens have been added/.test(n.title)), JSON.stringify(notes.body.items.map((n) => n.title)));

  // Reject: user told politely, nothing credited.
  const evePending = await request.post(`/v1/wallet/topups/${eveOrder.body.topupId}/submit`).set(auth(eve.token)).send({ utr: '999988887777' });
  assert.equal(evePending.status, 200);
  const rej = await request.post(`/v1/admin/payments/${eveOrder.body.topupId}/reject`).set(auth(admin.token)).send({ note: 'not in bank' });
  assert.equal(rej.status, 200);
  assert.equal(rej.body.status, 'rejected');
  assert.equal((await User.findById(eve.user.id).lean()).credits, 0);
  const history = await request.get('/v1/admin/payments?status=all').set(auth(admin.token));
  assert.ok(history.body.items.some((i) => i.status === 'rejected') && history.body.items.some((i) => i.status === 'succeeded'));
});

test('Hindi speaker gets the payment notice in Hindi', async () => {
  const hindi = await signup('Hindi User');
  await User.updateOne({ _id: hindi.user.id }, { $set: { language: 'hi' } });
  const wallet = await request.get('/v1/wallet').set(auth(hindi.token));
  const order = await request.post('/v1/wallet/topups').set(auth(hindi.token)).send({ packId: wallet.body.packs[0].id, region: 'in' });
  const sent = await request.post(`/v1/wallet/topups/${order.body.topupId}/submit`).set(auth(hindi.token)).send({ utr: '555566667777' });
  assert.match(sent.body.message, /24 घंटे/);
});

test('PAYMENT_PROVIDER=off -> honest "not set up" state', async () => {
  process.env.PAYMENT_PROVIDER = 'off';
  reloadConfig();
  const wallet = await request.get('/v1/wallet').set(auth(alice.token));
  assert.equal(wallet.body.paymentsAvailable, false);
  const res = await request.post('/v1/wallet/topups').set(auth(alice.token)).send({ packId: wallet.body.packs[0].id, region: 'IN' });
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'payments_unavailable');
  // Old gateway values left in a host .env still mean manual UPI.
  process.env.PAYMENT_PROVIDER = 'razorpay';
  reloadConfig();
  assert.equal((await request.get('/v1/wallet').set(auth(alice.token))).body.provider, 'manual_upi');
  assert.ok([401, 404].includes((await request.post('/v1/payments/webhook/razorpay').send('{}')).status), 'no public gateway webhooks');
});

test('admin usage: admins only, with spend, budget, revenue and top users', async () => {
  const denied = await request.get('/v1/admin/usage').set(auth(alice.token));
  assert.equal(denied.status, 403);
  const login = await request.post('/v1/auth/login').send({ email: 'boss-admin@example.com', password: 'correct-horse-battery' });
  const admin = { token: login.body.token };
  const res = await request.get('/v1/admin/usage').set(auth(admin.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.spend.tokens > 0);
  assert.equal(res.body.budget.usd, 10);
  assert.ok(res.body.revenue.thisMonth.length >= 1);
  assert.ok(res.body.topUsers.length >= 1);
  assert.equal(res.body.daily.length, 30);
  assert.ok(res.body.models.some((m) => m.model === 'mock-model'));
  const platform = await UsageCounter.findOne({ userId: null, period: monthKey() }).lean();
  assert.ok(platform.tokens > 0);
  // Profit in rupees: approved top-ups minus AI cost, overall and per user.
  assert.ok(res.body.profit.month.revenueInr > 0, JSON.stringify(res.body.profit));
  assert.ok(res.body.profit.inrPerUsd > 50);
  const p = res.body.profit.month;
  assert.ok(Math.abs(p.profitInr - (p.revenueInr - p.costInr)) < 0.01);
  const aliceRow = res.body.users.find((u) => u.userId === alice.user.id);
  assert.ok(aliceRow.revenueMinor > 0 && typeof aliceRow.costInr === 'number' && typeof aliceRow.profitInr === 'number');
});

test('packs always sell tokens above the worst-case AI cost', async () => {
  const { tokenPacks, costUsd } = await import('../src/config/pricing.js');
  const packs = tokenPacks();
  assert.deepEqual(packs.map((p) => [p.id, p.price.amount, p.tokens]), [
    ['starter', 9900, 200_000], ['hunter', 49900, 1_000_000], ['pro', 149900, 3_000_000], ['elite', 399900, 9_000_000],
  ]);
  const worstUsdPerM = costUsd('muse-spark-1.3', 0, 1_000_000, 0); // all output
  assert.ok(worstUsdPerM >= 4 && worstUsdPerM <= 5, String(worstUsdPerM));
  for (const p of packs) {
    const inrPerM = p.price.amount / 100 / (p.tokens / 1_000_000);
    assert.ok(inrPerM > worstUsdPerM * 90, `${p.id} sells 1M tokens for ₹${inrPerM}`); // ₹90/USD safety margin
  }
});

test('every billed token is deducted: hunt turn + after-hunt memory call, reasoning included', async () => {
  const payer = await signup('Payer');
  await User.updateOne({ _id: payer.user.id }, { $set: { credits: 1_000_000 } });
  // Use up the free allowance first so everything after comes off the balance.
  await recordUsage({ userId: payer.user.id, model: 'mock-model', promptTokens: 1000, completionTokens: 0 });
  const start = (await User.findById(payer.user.id).lean()).credits;
  // A provider that reports reasoning outside completion_tokens is still billed for it.
  await recordUsage({ userId: payer.user.id, model: 'mock-model', ...(await import('../src/config/pricing.js')).readUsage({ prompt_tokens: 100, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 30 }, total_tokens: 180 }) });
  assert.equal((await User.findById(payer.user.id).lean()).credits, start - 180);

  const chat = await request.post('/v1/chats').set(auth(payer.token)).send({ title: 'billing check' });
  await t.readStream(`/v1/chats/${chat.body.id}/messages`, payer.token, { body: { content: 'remember that I hunt on example.com' } });
  let events = [];
  for (let i = 0; i < 40; i += 1) {
    events = await UsageEvent.find({ userId: payer.user.id, chatId: chat.body.id }).lean();
    if (events.some((e) => e.kind === 'memory')) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(events.some((e) => e.kind === 'memory'), `memory call metered: ${events.map((e) => e.kind)}`);
  const billed = events.reduce((n, e) => n + e.paidTokens + e.freeTokens, 0);
  // Reported calls bill their real tokens; a call without usage bills the estimate.
  const total = events.reduce((n, e) => n + (e.usageReported ? e.tokens : e.estimatedTokens), 0);
  assert.equal(billed, total, 'every billable token lands on the user');
  const end = (await User.findById(payer.user.id).lean()).credits;
  assert.equal(start - 180 - end, events.reduce((n, e) => n + e.paidTokens, 0));
});

test('admin usage: exact per-user cost from provider usage, cached rate, unreported calls, CSV', async () => {
  const admin = await t.signupAdmin('Usage Admin', 'boss-admin@example.com').catch(async () => {
    // Already created by the test above: sign in again.
    const login = await request.post('/v1/auth/login').send({ email: 'boss-admin@example.com', password: 'correct-horse-battery' });
    return { token: login.body.token, user: login.body.user };
  });
  const dave = await signup('Dave Fixture');
  // Fixed fixtures on Meta Muse Spark 1.3 ($1.25 in / $0.15 cached / $4.25 out per 1M):
  // call 1: 10,000 prompt (4,000 cached) + 2,000 completion (1,500 reasoning)
  //   = 6,000*1.25 + 4,000*0.15 + 2,000*4.25 = 7,500 + 600 + 8,500 = 16,600 / 1e6 = $0.0166
  // call 2: 1,000 prompt + 100 completion = 1,250 + 425 = $0.001675
  // call 3: provider sent no usage -> 0 cost, flagged, balance charged by the estimate only
  await recordUsage({ userId: dave.user.id, model: 'muse-spark-1.3', promptTokens: 10_000, cachedTokens: 4_000, completionTokens: 2_000, reasoningTokens: 1_500 });
  await recordUsage({ userId: dave.user.id, model: 'muse-spark-1.3', promptTokens: 1_000, completionTokens: 100 });
  await User.updateOne({ _id: dave.user.id }, { $set: { credits: 1_000 } });
  await recordUsage({ userId: dave.user.id, model: 'muse-spark-1.3', usageReported: false, estimatedTokens: 300 });
  assert.equal((await User.findById(dave.user.id).lean()).credits, 700, 'missing usage still charges the estimate');

  const res = await request.get('/v1/admin/usage').set(auth(admin.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const row = res.body.users.find((u) => u.userId === dave.user.id);
  assert.equal(row.calls, 3);
  assert.equal(row.unreportedCalls, 1);
  assert.equal(row.promptTokens, 11_000);
  assert.equal(row.cachedTokens, 4_000);
  assert.equal(row.completionTokens, 2_100);
  assert.equal(row.reasoningTokens, 1_500);
  assert.equal(row.costUsd, 0.0183); // 0.0166 + 0.001675 = 0.018275 -> 4 decimals
  assert.ok(res.body.totals.allTime.costUsd >= 0.0183);
  assert.ok(res.body.totals.unreportedCalls >= 1);
  assert.match(res.body.accuracy.note, /dev\.meta\.ai/);
  const model = res.body.models.find((m) => m.model === 'muse-spark-1.3');
  assert.equal(model.cachedTokens, 4_000);

  const csv = await request.get('/v1/admin/usage.csv').set(auth(admin.token));
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  const line = csv.text.split('\n').find((l) => l.startsWith(dave.user.id));
  assert.ok(line.includes(',11000,4000,2100,1500,13100,0.0183,'), line);
  assert.equal((await request.get('/v1/admin/usage.csv').set(auth(dave.token))).status, 403);
});

test('teardown', async () => {
  await t.teardown();
});
