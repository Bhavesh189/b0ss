/**
 * Spending control + token packs.
 *  - every AI call is metered from the provider's own token counts
 *  - free allowance first, then purchased tokens; out of tokens -> 402 budget_exceeded (not a logout)
 *  - daily cap and platform USD budget stop spending
 *  - Stripe and Razorpay: checkout creation against local mocks, tokens credited ONLY by a
 *    signature-verified webhook, exactly once, with the amount checked
 *  - admin usage API is admin-only
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

// Local Stripe + Razorpay API mocks (Checkout Session / Orders).
const calls = { stripe: [], razorpay: [] };
const gateway = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/stripe/v1/checkout/sessions' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer sk_test_mock') return res.writeHead(401).end('{}');
      const form = new URLSearchParams(raw);
      calls.stripe.push(form);
      const id = `cs_test_${calls.stripe.length}`;
      return res.end(JSON.stringify({ id, url: `https://checkout.stripe.com/c/pay/${id}` }));
    }
    if (req.url === '/razorpay/v1/orders' && req.method === 'POST') {
      const body = JSON.parse(raw);
      calls.razorpay.push(body);
      return res.end(JSON.stringify({ id: `order_${calls.razorpay.length}`, amount: body.amount, currency: body.currency, status: 'created' }));
    }
    res.writeHead(404).end('{}');
  });
});
await new Promise((r) => gateway.listen(0, r));
const gw = `http://127.0.0.1:${gateway.address().port}`;

process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_mock';
process.env.STRIPE_API_BASE = `${gw}/stripe/v1`;
process.env.RAZORPAY_KEY_ID = 'rzp_test_mock';
process.env.RAZORPAY_KEY_SECRET = 'rzp_secret_mock';
process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_whsec_mock';
process.env.RAZORPAY_API_BASE = `${gw}/razorpay/v1`;
process.env.PAYMENT_PROVIDER = 'stripe';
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

function stripeSig(body, secret = 'whsec_test_mock', ts = Math.floor(Date.now() / 1000)) {
  return `t=${ts},v1=${crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
}
const rzpSig = (body, secret = 'rzp_whsec_mock') => crypto.createHmac('sha256', secret).update(body).digest('hex');

let alice;
test.after(() => gateway.close());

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
    if (usage.body?.tokens?.usedThisMonth > 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(usage.status, 200);
  assert.ok(usage.body.tokens.usedThisMonth > 0);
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

test('wallet lists packs; Stripe checkout is created server-side with the pack price', async () => {
  const wallet = await request.get('/v1/wallet').set(auth(alice.token));
  assert.equal(wallet.status, 200);
  assert.equal(wallet.body.paymentsAvailable, true);
  assert.equal(wallet.body.provider, 'stripe');
  assert.ok(wallet.body.packs.length >= 3);
  const pack = wallet.body.packs[0];
  // Client can't pick its own amount.
  const forged = await request.post('/v1/wallet/topups').set(auth(alice.token)).send({ packId: pack.id, amount: 1 });
  assert.equal(forged.status, 400);
  const res = await request.post('/v1/wallet/topups').set(auth(alice.token)).send({ packId: pack.id });
  assert.equal(res.status, 201);
  assert.equal(res.body.provider, 'stripe');
  assert.match(res.body.checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);
  const sent = calls.stripe.at(-1);
  assert.equal(sent.get('mode'), 'payment');
  assert.equal(sent.get('line_items[0][price_data][unit_amount]'), String(pack.price.amount));
  assert.equal(sent.get('line_items[0][price_data][currency]'), 'inr');

  const before = (await User.findById(alice.user.id).lean()).credits;
  const event = (type = 'checkout.session.completed', extra = {}) => JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type, data: { object: { id: res.body.providerOrderId, payment_status: 'paid', amount_total: pack.price.amount, currency: 'inr', ...extra } } });

  // Bad signature -> 403, nothing credited.
  const body = event();
  const bad = await request.post('/v1/payments/webhook/stripe').set('Stripe-Signature', stripeSig(body, 'wrong')).set('Content-Type', 'application/json').send(body);
  assert.equal(bad.status, 403);
  // Stale timestamp -> 403.
  const stale = await request.post('/v1/payments/webhook/stripe').set('Stripe-Signature', stripeSig(body, undefined, Math.floor(Date.now() / 1000) - 3600)).set('Content-Type', 'application/json').send(body);
  assert.equal(stale.status, 403);
  // Wrong amount -> ignored.
  const cheap = event('checkout.session.completed', { amount_total: 1 });
  await request.post('/v1/payments/webhook/stripe').set('Stripe-Signature', stripeSig(cheap)).set('Content-Type', 'application/json').send(cheap);
  assert.equal((await User.findById(alice.user.id).lean()).credits, before);
  // Good -> credited once, even if Stripe retries.
  for (let i = 0; i < 2; i += 1) {
    const ok = await request.post('/v1/payments/webhook/stripe').set('Stripe-Signature', stripeSig(body)).set('Content-Type', 'application/json').send(body);
    assert.equal(ok.status, 200);
  }
  assert.equal((await User.findById(alice.user.id).lean()).credits, before + pack.tokens);
  const status = await request.get(`/v1/wallet/topups/${res.body.topupId}`).set(auth(alice.token));
  assert.equal(status.body.status, 'succeeded');
  const tx = await request.get('/v1/wallet/transactions').set(auth(alice.token));
  assert.equal(tx.body.items[0].tokens, pack.tokens);
});

test('Razorpay: order + checkout params, signature-verified webhook credits once', async () => {
  process.env.PAYMENT_PROVIDER = 'razorpay';
  reloadConfig();
  const wallet = await request.get('/v1/wallet').set(auth(alice.token));
  assert.equal(wallet.body.provider, 'razorpay');
  const pack = wallet.body.packs[1];
  const res = await request.post('/v1/wallet/topups').set(auth(alice.token)).send({ packId: pack.id });
  assert.equal(res.status, 201);
  assert.equal(res.body.provider, 'razorpay');
  assert.equal(res.body.keyId, 'rzp_test_mock');
  assert.equal(res.body.amount, pack.price.amount);
  assert.equal(calls.razorpay.at(-1).amount, pack.price.amount);
  assert.ok(!JSON.stringify(res.body).includes('rzp_secret_mock'), 'secret never sent to the browser');

  const before = (await User.findById(alice.user.id).lean()).credits;
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: res.body.orderId, amount: pack.price.amount, currency: 'INR' } } } });
  const bad = await request.post('/v1/payments/webhook/razorpay').set('X-Razorpay-Signature', rzpSig(body, 'nope')).set('Content-Type', 'application/json').send(body);
  assert.equal(bad.status, 403);
  const ok = await request.post('/v1/payments/webhook/razorpay').set('X-Razorpay-Signature', rzpSig(body)).set('Content-Type', 'application/json').send(body);
  assert.equal(ok.status, 200);
  // order.paid for the same order must not double-credit.
  const paid = JSON.stringify({ event: 'order.paid', payload: { order: { entity: { id: res.body.orderId, amount_paid: pack.price.amount, currency: 'INR' } } } });
  await request.post('/v1/payments/webhook/razorpay').set('X-Razorpay-Signature', rzpSig(paid)).set('Content-Type', 'application/json').send(paid);
  assert.equal((await User.findById(alice.user.id).lean()).credits, before + pack.tokens);
});

test('PAYMENT_PROVIDER unset: Stripe is the default, Razorpay only a fallback', async () => {
  const savedStripe = process.env.STRIPE_SECRET_KEY;
  process.env.PAYMENT_PROVIDER = '';
  reloadConfig();
  // Both configured -> Stripe wins.
  let wallet = await request.get('/v1/wallet').set(auth(alice.token));
  assert.equal(wallet.body.provider, 'stripe');
  const res = await request.post('/v1/wallet/topups').set(auth(alice.token)).send({ packId: wallet.body.packs[0].id });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.provider, 'stripe');
  // Stripe missing -> Razorpay backup takes over.
  process.env.STRIPE_SECRET_KEY = '';
  reloadConfig();
  wallet = await request.get('/v1/wallet').set(auth(alice.token));
  assert.equal(wallet.body.provider, 'razorpay');
  assert.equal(wallet.body.paymentsAvailable, true);
  process.env.STRIPE_SECRET_KEY = savedStripe;
  process.env.PAYMENT_PROVIDER = 'razorpay';
  reloadConfig();
});

test('no provider configured -> honest "not set up" state', async () => {
  const saved = process.env.RAZORPAY_KEY_ID;
  process.env.RAZORPAY_KEY_ID = '';
  reloadConfig();
  const wallet = await request.get('/v1/wallet').set(auth(alice.token));
  assert.equal(wallet.body.paymentsAvailable, false);
  const res = await request.post('/v1/wallet/topups').set(auth(alice.token)).send({ packId: wallet.body.packs[0].id });
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'payments_unavailable');
  process.env.RAZORPAY_KEY_ID = saved;
  process.env.PAYMENT_PROVIDER = 'stripe';
  reloadConfig();
});

test('admin usage: admins only, with spend, budget, revenue and top users', async () => {
  const denied = await request.get('/v1/admin/usage').set(auth(alice.token));
  assert.equal(denied.status, 403);
  const admin = await t.signupAdmin('Admin', 'boss-admin@example.com');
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
