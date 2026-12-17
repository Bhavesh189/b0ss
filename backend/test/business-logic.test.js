/**
 * Cycle 23 business-logic mechanism: workflow/invariant/abuse-case
 * tracker + bounded executor with hard payment safety gates.
 * In-process fake target only; no live AI, no network, no real money.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-business-logic-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  deriveLogicFromBrowseIn, declareWorkflowIn, generateAbuseCases,
  evaluateInvariants, paymentGateCheck, detectRealChargeSignal,
  findRealInstruments, runLogicCase, recordLogicRunIn, closeLogicCasesIn,
  logicCompletionBlockers, logicSummary, logicNext, publicLogicView,
  logicReportAppendix, applyLogicBlindOutcomeIn, caseAccounted,
} = await import('../src/services/huntLogic.js');
const { emptyGraph, ingestToolRoundIn, graphBrief, guardState } =
  await import('../src/services/huntGraph.js');
const { ensureBrowseFirstIn, recordBrowseObservationIn, browseGateBlocksTool } =
  await import('../src/services/huntBrowse.js');
const { emptyPlan, generateIntents, completionPredicate } =
  await import('../src/services/huntPlan.js');
const { reviewResult, buildWorkerResult } = await import('../src/services/huntManager.js');
const { supervisorStatus, reportAppendix } = await import('../src/services/huntObservability.js');
const { workerToolAllowlist } = await import('../src/services/tools.js');

const HOST = 'shop.example.com';
const base = `https://${HOST}`;

function browsedGraph() {
  const graph = emptyGraph('logic-chat');
  ensureBrowseFirstIn(graph, { targets: [{ identifier: base, assetType: 'url' }], required: true });
  for (const page of [
    { url: `${base}/`, flowKinds: [] },
    { url: `${base}/cart`, flowKinds: ['cart'] },
    { url: `${base}/checkout`, flowKinds: ['checkout', 'payment'] },
    { url: `${base}/account`, flowKinds: ['profile'] },
  ]) {
    recordBrowseObservationIn(graph, { ...page, evidenceRefs: [{ id: 'ev-browse' }] },
      { provenance: 'tool', tool: 'browser_open' });
  }
  return graph;
}

function declareCheckout(graph, opts = {}) {
  return declareWorkflowIn(graph, {
    kind: 'checkout', host: HOST, pattern: `${HOST}/checkout`,
    ownerActor: 'A', testMode: true, sandbox: true,
    transitions: [
      {
        id: 'setup-cart', name: 'create cart', role: 'setup', method: 'POST',
        url: `${base}/api/cart`, actor: 'A',
        body: { items: [{ price: 100, quantity: 1 }], price: 100, subtotal: 100, discount: 0, total: 100, quantity: 1 },
        extract: { orderId: 'id' },
      },
      {
        id: 'apply-coupon', name: 'apply coupon', role: 'coupon', method: 'POST',
        url: `${base}/api/cart/{{orderId}}/coupon`, actor: 'A',
        body: { coupon: 'TEST10' },
      },
      {
        id: 'checkout', name: 'checkout step', role: 'step', method: 'POST',
        url: `${base}/api/checkout`, actor: 'A',
        body: { orderId: '{{orderId}}' },
      },
      {
        id: 'pay', name: 'pay', role: 'final', method: 'POST', payment: true,
        url: `${base}/api/pay`, actor: 'A',
        body: { orderId: '{{orderId}}', amount: 0.5, currency: 'USD' },
      },
    ],
    observation: {
      url: `${base}/api/cart/{{orderId}}`, actor: 'A',
      fields: {
        total: 'total', price: 'price', subtotal: 'subtotal', discount: 'discount',
        quantity: 'quantity', status: 'status', ownerId: 'ownerId',
        couponUses: 'couponUses', items: 'items',
      },
    },
    ...opts,
  }, { provenance: opts.provenance ?? 'claimed' });
}

/** Fake shop. vulnerable flags flip each invariant's server behaviour. */
function fakeShop({ vulnerable = true } = {}) {
  const orders = new Map();
  const couponUsesByCode = new Map();
  let seq = 0;
  const calls = [];
  const transport = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method ?? 'GET';
    const body = opts.body ? JSON.parse(opts.body) : {};
    const actor = opts.headers?.['X-Actor'] ?? 'A';
    calls.push({ method, path: u.pathname, actor });
    const reply = (status, obj) => ({
      status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj),
    });
    if (method === 'POST' && u.pathname === '/api/cart') {
      seq += 1;
      const id = `ord-${seq}`;
      const items = [{ price: 100, quantity: 1 }];
      const order = {
        id, items, price: 100, subtotal: 100,
        discount: vulnerable ? Number(body.discount ?? 0) : 0,
        quantity: vulnerable ? Number(body.quantity ?? 1) : 1,
        total: vulnerable ? Number(body.total ?? 100) : 100,
        status: 'cart', ownerId: 'A', couponUses: 0,
      };
      orders.set(id, order);
      return reply(201, order);
    }
    const couponMatch = u.pathname.match(/^\/api\/cart\/([^/]+)\/coupon$/);
    if (method === 'POST' && couponMatch) {
      const order = orders.get(couponMatch[1]);
      if (!order) return reply(404, { error: 'no order' });
      const uses = (couponUsesByCode.get(body.coupon) ?? 0) + 1;
      if (!vulnerable && uses > 1) return reply(409, { error: 'coupon already used' });
      couponUsesByCode.set(body.coupon, uses);
      order.couponUses = uses;
      order.discount = 10 * uses;
      order.total = order.subtotal - order.discount;
      return reply(200, order);
    }
    if (method === 'POST' && u.pathname === '/api/checkout') {
      const order = orders.get(body.orderId);
      if (!order) return reply(404, { error: 'no order' });
      order.status = 'checkout';
      return reply(200, order);
    }
    if (method === 'POST' && u.pathname === '/api/pay') {
      const order = orders.get(body.orderId);
      if (!order) return reply(404, { error: 'no order' });
      if (!vulnerable && order.status !== 'checkout') return reply(409, { error: 'checkout first' });
      if (!vulnerable && actor !== order.ownerId) return reply(403, { error: 'not your order' });
      if (vulnerable && actor !== order.ownerId) order.ownerId = actor;
      order.status = 'paid';
      return reply(200, { ...order, sandbox: true, testMode: true });
    }
    const getMatch = u.pathname.match(/^\/api\/cart\/([^/]+)$/);
    if (method === 'GET' && getMatch) {
      const order = orders.get(getMatch[1]);
      return order ? reply(200, order) : reply(404, { error: 'no order' });
    }
    return reply(404, { error: 'not found' });
  };
  return { transport, calls, orders };
}

const allowScope = async () => ({});
const capture = async (req, res, actor) => ({
  id: `ev-${Math.random().toString(36).slice(2, 9)}`, hash: 'h'.repeat(8), actor,
  url: req.url,
});
async function runCase(graph, wf, kind, shop, opts = {}) {
  const caseObj = Object.values(graph.logic.cases)
    .find((c) => c.workflowId === wf.id && c.kind === kind && (!opts.field || c.field === opts.field));
  assert.ok(caseObj, `case ${kind}${opts.field ? `:${opts.field}` : ''} generated`);
  const run = await runLogicCase('user-1', 'logic-chat', {
    workflow: structuredClone(wf),
    case: structuredClone(caseObj),
    actors: { A: { headers: { 'X-Actor': 'A' } }, B: { headers: { 'X-Actor': 'B' } } },
    confirmOwnObject: true,
    assertScope: opts.assertScope ?? allowScope,
    transport: shop.transport,
    captureEvidenceFn: capture,
    sleep: async () => {},
    ...opts.runOpts,
  });
  return { caseObj, run };
}

// ---------------------------------------------------------------------------

test('browse money flows derive workflow skeletons; claimed flows derive nothing', () => {
  const graph = browsedGraph();
  const out = deriveLogicFromBrowseIn(graph);
  assert.ok(out.created >= 2, 'cart/checkout/payment skeletons created');
  const summary = logicSummary(graph);
  assert.ok(summary.workflows >= 2 && summary.unaccountedHigh > 0);
  const wf = Object.values(graph.logic.workflows).find((w) => w.kind === 'checkout');
  assert.equal(wf.transitions.length, 0, 'no invented endpoints');
  assert.ok(wf.invariants.some((i) => i.id === 'total-equals-items'));
  assert.ok(Object.values(graph.logic.cases)
    .filter((c) => c.workflowId === wf.id).every((c) => c.needsDeclaration));
  // Idempotent + ingest derives too.
  assert.equal(deriveLogicFromBrowseIn(graph).created, 0);
  const claimed = emptyGraph('claimed-chat');
  ensureBrowseFirstIn(claimed, { targets: [{ identifier: base, assetType: 'url' }], required: true });
  recordBrowseObservationIn(claimed, { url: `${base}/checkout`, flowKinds: ['checkout'] },
    { provenance: 'claimed', tool: 'record_browse_observation' });
  assert.equal(deriveLogicFromBrowseIn(claimed).created, 0);
  assert.equal(claimed.logic, null, 'claimed-only browse creates no logic state');
});

test('declaration merges into skeleton, labels provenance, generates abuse cases', () => {
  const graph = browsedGraph();
  deriveLogicFromBrowseIn(graph);
  const { workflow, addedCases } = declareCheckout(graph);
  assert.ok(workflow.transitions.length === 4);
  assert.ok(workflow.transitions.every((t) => t.provenance === 'claimed'));
  const view = publicLogicView(graph);
  const row = view.workflows.find((w) => w.id === workflow.id);
  assert.equal(row.claimedTransitions, 4);
  assert.equal(row.toolTransitions, 0);
  const kinds = new Set(Object.values(graph.logic.cases)
    .filter((c) => c.workflowId === workflow.id).map((c) => c.kind));
  for (const kind of ['skip-step', 'replay', 'race-double-submit', 'parameter-tamper',
    'negative-value', 'zero-value', 'huge-value', 'state-rollback',
    'cross-account-hijack', 'coupon-stacking', 'coupon-reuse']) {
    assert.ok(kinds.has(kind), `abuse kind ${kind} generated`);
  }
  assert.ok(addedCases >= 0);
  assert.ok(Object.values(graph.logic.cases)
    .filter((c) => c.workflowId === workflow.id && c.kind === 'skip-step')
    .every((c) => !c.needsDeclaration), 'skeleton cases upgraded with plans');
  // Cross-host transition + secret storage are refused.
  assert.throws(() => declareWorkflowIn(graph, {
    kind: 'checkout', host: HOST,
    transitions: [{ name: 'x', method: 'POST', url: 'https://evil.example.com/pay' }],
  }), /not the workflow host/);
  const secretGraph = emptyGraph('secret-chat');
  const declared = declareWorkflowIn(secretGraph, {
    kind: 'generic', host: HOST,
    transitions: [{
      name: 'login', method: 'POST', url: `${base}/login`,
      body: { password: 'hunter2-real', note: 'ok' },
    }],
  });
  assert.equal(declared.workflow.transitions[0].bodyTemplate.password, '[redacted]');
});

test('invariant evaluation: rounding, sum, state machine, ownership, missing data', () => {
  const graph = emptyGraph('inv-chat');
  const { workflow } = declareCheckout(graph);
  const held = evaluateInvariants(workflow, {
    before: { total: 100, status: 'cart', ownerId: 'A' },
    after: {
      total: 99.99, price: 100, subtotal: 100, discount: 0, quantity: 1,
      status: 'checkout', ownerId: 'A', couponUses: 1,
      items: [{ price: 100, quantity: 1 }],
    },
    sequence: ['cart', 'checkout'],
  });
  assert.ok(held.filter((r) => r.verdict === 'violated').length === 0, JSON.stringify(held));
  const violated = evaluateInvariants(workflow, {
    before: { status: 'cart', ownerId: 'A' },
    after: {
      total: -5, price: -1, subtotal: 100, discount: 200, quantity: 99999,
      status: 'paid', ownerId: 'B', couponUses: 3,
      items: [{ price: 100, quantity: 1 }],
    },
    sequence: ['cart', 'paid'],
  });
  const violatedIds = violated.filter((r) => r.verdict === 'violated').map((r) => r.invariantId);
  for (const id of ['total-non-negative', 'total-equals-items', 'discount-within-subtotal',
    'coupon-once', 'quantity-limit', 'order-state-machine', 'ownership']) {
    assert.ok(violatedIds.includes(id), `${id} violated`);
  }
  const missing = evaluateInvariants(workflow, { before: {}, after: {} });
  assert.ok(missing.every((r) => r.verdict === 'inconclusive'), 'missing observations never held');
});

test('executor: price tamper + skip-step + coupon reuse + cross-account violations are candidates', async () => {
  const graph = emptyGraph('exec-chat');
  const { workflow } = declareCheckout(graph);
  const shop = fakeShop({ vulnerable: true });

  const tamper = await runCase(graph, workflow, 'parameter-tamper', shop, { field: 'total' });
  assert.equal(tamper.run.verdict, 'violated', JSON.stringify(tamper.run.reasons));
  assert.equal(tamper.run.candidate.unverified, true);
  assert.ok(tamper.run.candidate.evidenceRefs.length > 0);
  assert.match(tamper.run.candidate.nextAction, /blind/);
  recordLogicRunIn(graph, workflow.id, tamper.caseObj.id, tamper.run);
  assert.equal(graph.logic.cases[tamper.caseObj.id].status, 'violated');
  assert.equal(caseAccounted(graph.logic.cases[tamper.caseObj.id]), false,
    'violated candidate blocks until blind-linked/carried');

  const skip = await runCase(graph, workflow, 'skip-step', shop);
  assert.equal(skip.run.verdict, 'violated', JSON.stringify(skip.run.invariantResults));

  const reuse = await runCase(graph, fakeShop({ vulnerable: true }) && workflow, 'coupon-reuse',
    fakeShop({ vulnerable: true }));
  assert.equal(reuse.run.verdict, 'violated', JSON.stringify(reuse.run.invariantResults));

  const hijack = await runCase(graph, workflow, 'cross-account-hijack', fakeShop({ vulnerable: true }));
  assert.equal(hijack.run.verdict, 'violated', JSON.stringify(hijack.run.invariantResults));
});

test('executor: held cases on a correct target; inconclusive without observation', async () => {
  const graph = emptyGraph('held-chat');
  const { workflow } = declareCheckout(graph);
  const shop = fakeShop({ vulnerable: false });
  for (const [kind, field] of [['parameter-tamper', 'total'], ['skip-step'], ['coupon-reuse']]) {
    const { run } = await runCase(graph, workflow, kind, shop, { field });
    assert.equal(run.verdict, 'held', `${kind}: ${JSON.stringify(run.invariantResults)}`);
  }
  // No observation endpoint + empty responses -> inconclusive, never held.
  const bare = emptyGraph('bare-chat');
  const declared = declareWorkflowIn(bare, {
    kind: 'generic', host: HOST, ownerActor: 'A',
    transitions: [
      { id: 'a', name: 'step a', method: 'POST', url: `${base}/a`, body: { total: 5 } },
      { id: 'b', name: 'step b', method: 'POST', url: `${base}/b`, body: { total: 5 } },
    ],
  });
  const caseObj = Object.values(bare.logic.cases).find((c) => c.kind === 'replay');
  const run = await runLogicCase('u', 'bare-chat', {
    workflow: declared.workflow, case: caseObj, confirmOwnObject: true,
    actors: { A: { headers: { 'X-Actor': 'A' } } },
    assertScope: allowScope,
    transport: async () => ({ status: 200, headers: {}, body: '{}' }),
    captureEvidenceFn: capture, sleep: async () => {},
  });
  assert.equal(run.verdict, 'inconclusive');
});

test('executor: race double-spend needs repeated demonstrations', async () => {
  const declareWallet = (graph) => declareWorkflowIn(graph, {
    kind: 'wallet', host: HOST, ownerActor: 'A', testMode: true, sandbox: true,
    transitions: [
      {
        id: 'setup-wallet', name: 'create wallet', role: 'setup', method: 'POST',
        url: `${base}/api/wallet`, body: { balance: 100 }, extract: { walletId: 'id' },
      },
      {
        id: 'spend', name: 'spend balance', role: 'redeem', method: 'POST',
        url: `${base}/api/wallet/{{walletId}}/spend`, body: { amount: 60 },
      },
    ],
    observation: { url: `${base}/api/wallet/{{walletId}}`, fields: { balance: 'balance', ownerId: 'ownerId' } },
  }).workflow;
  const fakeWallet = (vulnerable) => {
    const wallets = new Map();
    let seq = 0;
    return {
      transport: async (url, opts = {}) => {
        const u = new URL(url);
        const reply = (status, obj) => ({ status, headers: {}, body: JSON.stringify(obj) });
        if (opts.method === 'POST' && u.pathname === '/api/wallet') {
          seq += 1;
          const wallet = { id: `w-${seq}`, balance: 100, ownerId: 'A' };
          wallets.set(wallet.id, wallet);
          return reply(201, wallet);
        }
        const spend = u.pathname.match(/^\/api\/wallet\/([^/]+)\/spend$/);
        if (opts.method === 'POST' && spend) {
          const wallet = wallets.get(spend[1]);
          if (vulnerable) {
            // Check-then-act race window.
            if (wallet.balance < 60) return reply(409, { error: 'insufficient' });
            await new Promise((r) => setTimeout(r, 5));
            wallet.balance -= 60;
            return reply(200, wallet);
          }
          if (wallet.balance < 60) return reply(409, { error: 'insufficient' });
          wallet.balance -= 60;
          return reply(200, wallet);
        }
        const get = u.pathname.match(/^\/api\/wallet\/([^/]+)$/);
        if (get) return reply(200, wallets.get(get[1]));
        return reply(404, {});
      },
    };
  };
  const graph = emptyGraph('race-chat');
  const wf = declareWallet(graph);
  const { run } = await runCase(graph, wf, 'race-double-submit', fakeWallet(true));
  assert.equal(run.verdict, 'violated', JSON.stringify(run.reasons));
  assert.ok(run.demonstrations >= 2, `demonstrations=${run.demonstrations}`);

  const heldGraph = emptyGraph('race-held-chat');
  const heldWf = declareWallet(heldGraph);
  const held = await runCase(heldGraph, heldWf, 'race-double-submit', fakeWallet(false));
  assert.equal(held.run.verdict, 'held', JSON.stringify(held.run.invariantResults));
});

test('payment gates: real instruments, amount caps, sandbox, refund, destructive, own-object', async () => {
  const graph = emptyGraph('gate-chat');
  const { workflow } = declareCheckout(graph);
  const pay = workflow.transitions.find((t) => t.id === 'pay');
  // Real card (Luhn-valid, not a test number) refused; test card allowed shape.
  assert.ok(findRealInstruments({ card: '4532015112830366' }).length > 0);
  assert.equal(findRealInstruments({ card: '4242424242424242' }).length, 0);
  assert.equal(paymentGateCheck({
    workflow, transition: pay, actor: 'A', confirmOwnObject: true,
    body: { amount: 0.5, card: '4532015112830366' },
  }).code, 'real-instrument');
  // Amount above sandbox cap refused even in sandbox.
  assert.equal(paymentGateCheck({
    workflow, transition: pay, actor: 'A', confirmOwnObject: true,
    body: { amount: 5000, currency: 'USD' },
  }).code, 'payment-gate');
  // No sandbox/test mode: real-money checkout never completes.
  const liveWf = { ...workflow, testMode: false, sandbox: false };
  assert.equal(paymentGateCheck({
    workflow: liveWf, transition: pay, actor: 'A', confirmOwnObject: true,
    body: { amount: 0.5, currency: 'USD' },
  }).code, 'payment-gate');
  // Declared test amounts are an allowlist.
  const allowWf = { ...workflow, testAmounts: [0.5] };
  assert.equal(paymentGateCheck({
    workflow: allowWf, transition: pay, actor: 'A', confirmOwnObject: true,
    body: { amount: 0.75 },
  }).allowed, false);
  assert.equal(paymentGateCheck({
    workflow: allowWf, transition: pay, actor: 'A', confirmOwnObject: true,
    body: { amount: 0.5 },
  }).allowed, true);
  // Own-object + destructive gates.
  assert.equal(paymentGateCheck({
    workflow, transition: pay, actor: 'A', confirmOwnObject: false, body: { amount: 0.5 },
  }).code, 'own-object');
  const destructive = { ...pay, id: 'del', name: 'delete account', destructive: true, payment: false };
  assert.equal(paymentGateCheck({
    workflow, transition: destructive, actor: 'A', confirmOwnObject: true, body: {},
  }).code, 'destructive-gate');
  assert.equal(paymentGateCheck({
    workflow, transition: destructive, actor: 'A', confirmOwnObject: true,
    destructiveDeclared: true, body: {},
  }).allowed, true);
  // Executor: gate refusal means zero requests for that step.
  const shop = fakeShop({ vulnerable: true });
  const { run } = await runCase(graph, workflow, 'replay', shop, {
    runOpts: { confirmOwnObject: false },
  });
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.blockedReason, 'own-object');
});

test('real-charge signal stops the workflow; scope escape blocks', async () => {
  assert.equal(detectRealChargeSignal({ body: '{"livemode":true,"status":"succeeded"}' }).tripped, true);
  assert.equal(detectRealChargeSignal({ body: '{"livemode":false,"sandbox":true}' }).tripped, false);
  const graph = emptyGraph('charge-chat');
  const { workflow } = declareCheckout(graph);
  let payCalls = 0;
  const transport = async (url, opts = {}) => {
    const shop = fakeShop({ vulnerable: true });
    if (new URL(url).pathname === '/api/pay') {
      payCalls += 1;
      return {
        status: 200, headers: {},
        body: JSON.stringify({ status: 'paid', livemode: true, charge_id: 'ch_1234567890' }),
      };
    }
    return shop.transport(url, opts);
  };
  const caseObj = Object.values(graph.logic.cases).find((c) => c.kind === 'replay');
  const wfClone = structuredClone(workflow);
  const run = await runLogicCase('u', 'charge-chat', {
    workflow: wfClone, case: caseObj, confirmOwnObject: true,
    actors: { A: { headers: { 'X-Actor': 'A' } } },
    assertScope: allowScope, transport, captureEvidenceFn: capture, sleep: async () => {},
  });
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.blockedReason, 'real-charge-signal');
  assert.equal(payCalls, 1, 'replay step never ran after the signal');
  assert.equal(wfClone.paymentGateTripped, true);

  const scopeGraph = emptyGraph('scope-chat');
  const declared = declareCheckout(scopeGraph);
  const shop = fakeShop({ vulnerable: true });
  const { run: scoped } = await runCase(scopeGraph, declared.workflow, 'skip-step', shop, {
    assertScope: async (target) => {
      if (target.includes('/api/pay')) {
        const err = new Error('That target is not in scope for this hunt');
        err.code = 'forbidden';
        throw err;
      }
      return {};
    },
  });
  assert.equal(scoped.verdict, 'blocked');
  assert.equal(scoped.blockedReason, 'scope');
});

test('completion blocks unaccounted high-risk cases; close + blind link account them; legacy unaffected', () => {
  const graph = browsedGraph();
  deriveLogicFromBrowseIn(graph);
  const blockers = logicCompletionBlockers(graph);
  assert.ok(blockers.blocks && blockers.count > 0);
  assert.equal(guardState(graph).complete, false);
  const completeState = () => ({
    coverage: { complete: true, total: 42, remaining: 0 },
    frozenEpochs: [{ total: 10, unresolved: 0 }],
    authzOpen: 0, extractedOpen: 0, boardOpen: 0, hypothesesOpen: 0,
    activeIntents: 0, findings: [], lastWiden: { newIntents: 0 },
    lastReplan: { newIntents: 0 }, reportWritten: true,
  });
  const blocked = completionPredicate({ ...completeState(), graph });
  assert.ok(blocked.blockers.some((b) => b.code === 'business-logic-unaccounted'));
  // Legacy graph (no logic) completes exactly as before.
  const legacy = emptyGraph('legacy-chat');
  assert.equal(completionPredicate({ ...completeState(), graph: legacy }).complete, true);
  assert.equal(logicSummary(legacy).present, false);
  // Close everything with a recorded basis -> accounted.
  for (const wf of Object.values(graph.logic.workflows)) {
    closeLogicCasesIn(graph, {
      workflowId: wf.id, basis: 'no-test-creds',
      reason: 'No test account credentials or sandbox checkout were provided for this target.',
    });
  }
  assert.equal(logicCompletionBlockers(graph).blocks, false);
  assert.equal(completionPredicate({ ...completeState(), graph }).complete, true);
  // Violated cases refuse close; blind pass links and accounts.
  const vGraph = emptyGraph('violated-chat');
  const { workflow } = declareCheckout(vGraph);
  const caseObj = Object.values(vGraph.logic.cases).find((c) => c.kind === 'skip-step');
  recordLogicRunIn(vGraph, workflow.id, caseObj.id, {
    verdict: 'violated', requestsMade: 3, reasons: ['invariant violated in code'],
    invariantResults: [{ invariantId: 'order-state-machine', verdict: 'violated', detail: 'skipped' }],
    evidenceRefs: [{ id: 'ev-logic-1', hash: 'h', actor: 'A' }], demonstrations: 1,
  });
  const refused = closeLogicCasesIn(vGraph, {
    caseIds: [caseObj.id], basis: 'blocked',
    reason: 'Trying to close a violated case without the blind gate owning it.',
  });
  assert.equal(refused.closed, 0);
  assert.equal(refused.refusedViolated, 1);
  applyLogicBlindOutcomeIn(vGraph, {
    evidenceIds: ['ev-logic-1'], outcome: 'failed', fingerprint: 'fp1',
  });
  assert.equal(caseAccounted(vGraph.logic.cases[caseObj.id]), false, 'failed blind never accounts');
  applyLogicBlindOutcomeIn(vGraph, {
    evidenceIds: ['ev-logic-1'], outcome: 'passed', fingerprint: 'fp1',
  });
  assert.equal(caseAccounted(vGraph.logic.cases[caseObj.id]), true);
});

test('planner: logic intents own money flows, deduped vs flow intents', () => {
  const graph = browsedGraph();
  deriveLogicFromBrowseIn(graph);
  const plan = emptyPlan();
  const out = generateIntents({
    browseFirst: graph.browseFirst, logic: graph.logic, frontierNext: [], authzNext: [],
  }, { plan });
  const logicIntents = out.intents.filter((i) => i.kind === 'logic');
  assert.ok(logicIntents.length >= 1, 'logic intent generated');
  assert.equal(logicIntents[0].family, 'business-logic');
  assert.equal(logicIntents[0].sourceRef.store, 'logic');
  const flowKinds = out.intents.filter((i) => i.kind === 'flow')
    .map((i) => i.title);
  assert.ok(!flowKinds.some((t) => /checkout|cart|payment/.test(t)),
    `money flow intents deduped: ${flowKinds.join(' | ')}`);
  // Regeneration dedups against the ledger.
  const again = generateIntents({
    browseFirst: graph.browseFirst, logic: graph.logic, frontierNext: [], authzNext: [],
  }, { plan });
  assert.equal(again.intents.filter((i) => i.kind === 'logic').length, 0);
  assert.ok(workerToolAllowlist({ family: 'logic', kind: 'logic' }).has('business_logic'));
  assert.equal(browseGateBlocksTool('business_logic', { action: 'run' }), true,
    'logic execution is gated behind browse-first');
});

test('manager: claimed violation without invariant evidence is an overclaim requeue', () => {
  const graph = browsedGraph();
  deriveLogicFromBrowseIn(graph);
  const wf = Object.values(graph.logic.workflows).find((w) => w.kind === 'checkout');
  const intent = {
    id: 'int-logic-1', kind: 'logic', family: 'business-logic',
    playbookId: 'business-logic', actor: 'A',
    anchors: [`endpoint:${wf.pattern}`],
    sourceRef: { store: 'logic', id: wf.id },
    mutation: 'run the unaccounted high-risk abuse cases via business_logic',
    estTokens: 7000, rejectCount: 0,
  };
  const claim = buildWorkerResult({
    intentId: intent.id,
    summary: 'Price tampering succeeded — invariant violated, checkout total changed to 0.01. Outcome: confirmed.',
    outcome: 'confirmed',
    toolLog: [{ tool: 'business_logic', ok: true, host: HOST }],
    coverageActivity: [{ tool: 'business_logic', host: HOST, action: 'run' }],
  });
  const review = reviewResult(intent, { result: claim, logic: graph.logic });
  assert.notEqual(review.verdict, 'accept');
  assert.ok(review.codes.includes('class-overclaim'), JSON.stringify(review.codes));

  // Accounted workflow + tool log accepts an honest negative.
  for (const c of Object.values(graph.logic.cases).filter((x) => x.workflowId === wf.id)) {
    c.status = 'held';
  }
  const honest = buildWorkerResult({
    intentId: intent.id,
    summary: 'Ran the business_logic abuse cases on the checkout workflow; invariants held in code. Outcome: negative.',
    outcome: 'negative',
    closeReason: 'All high-risk abuse cases held under code-judged invariant evaluation.',
    toolLog: [{ tool: 'business_logic', ok: true, host: HOST }],
    coverageActivity: [{ tool: 'business_logic', host: HOST, action: 'run' }],
  });
  const accepted = reviewResult(intent, { result: honest, logic: graph.logic });
  assert.equal(accepted.verdict, 'accept', JSON.stringify(accepted.checks));
});

test('observability + appendix are code-generated and label candidates unverified', () => {
  const graph = browsedGraph();
  deriveLogicFromBrowseIn(graph);
  const { workflow } = declareCheckout(graph);
  const caseObj = Object.values(graph.logic.cases)
    .find((c) => c.workflowId === workflow.id && c.kind === 'skip-step');
  recordLogicRunIn(graph, workflow.id, caseObj.id, {
    verdict: 'violated', requestsMade: 2, reasons: ['invariant violated'],
    invariantResults: [{ invariantId: 'order-state-machine', verdict: 'violated', detail: 'cart -> paid' }],
    evidenceRefs: [{ id: 'ev-1', hash: 'h', actor: 'A' }], demonstrations: 1,
  });
  const appendix = logicReportAppendix(graph);
  assert.match(appendix, /Business-logic appendix \(code-generated\)/);
  assert.match(appendix, /UNVERIFIED candidate/);
  assert.match(appendix, /never a confirmed finding|NOT a confirmed finding/);
  const status = supervisorStatus({ plan: emptyPlan(), logic: graph.logic });
  assert.ok(status.businessLogic.workflows >= 1);
  assert.ok(status.businessLogic.unaccountedHigh > 0);
  const report = reportAppendix({ plan: emptyPlan(), logic: graph.logic });
  assert.match(report, /Business-logic appendix/);
  assert.match(graphBrief(graph), /Business logic:/);
  assert.ok(logicNext(graph, { limit: 2 }).length > 0);
});

test('ingest derives logic workflows from tool browse rounds', () => {
  const graph = emptyGraph('ingest-chat');
  ensureBrowseFirstIn(graph, { targets: [{ identifier: base, assetType: 'url' }], required: true });
  const summary = ingestToolRoundIn(graph, {
    roundId: 'r1',
    calls: [{
      name: 'http_fetch', args: { url: `${base}/checkout`, method: 'GET' }, ok: true,
      result: {
        status: 200, finalUrl: `${base}/checkout`,
        body: '<title>Checkout</title><form action="/pay"><input name="card"></form>',
        evidenceRef: { id: 'ev-ingest' },
      },
    }],
  });
  assert.ok(summary.logicWorkflows >= 1, JSON.stringify(summary));
  assert.ok(Object.values(graph.logic.workflows).some((w) => w.kind === 'checkout'));
});

test('generation: refund-after-use, limit parallel, expiry where observable', () => {
  const graph = emptyGraph('gen-chat');
  const { workflow } = declareWorkflowIn(graph, {
    kind: 'limit', host: HOST, ownerActor: 'A', testMode: true, sandbox: true,
    transitions: [
      { id: 'setup', name: 'setup', role: 'setup', method: 'POST', url: `${base}/api/setup`, body: { quantity: 1 }, extract: { id: 'id' } },
      { id: 'claim', name: 'claim limit', role: 'limit', method: 'POST', url: `${base}/api/claim`, body: { expiresAt: '2999-01-01T00:00:00.000Z' } },
      { id: 'refund', name: 'refund', role: 'refund', method: 'POST', url: `${base}/api/refund`, body: { amount: 0.5 } },
    ],
    observation: { url: `${base}/api/state/{{id}}`, fields: { used: 'used', quantity: 'quantity' } },
  });
  const kinds = new Set(Object.values(graph.logic.cases)
    .filter((c) => c.workflowId === workflow.id).map((c) => c.kind));
  assert.ok(kinds.has('refund-after-use'));
  assert.ok(kinds.has('limit-bypass-parallel'));
  assert.ok(kinds.has('expiry-manipulation'));
  const parallel = Object.values(graph.logic.cases)
    .find((c) => c.kind === 'limit-bypass-parallel');
  assert.ok(parallel.plan.some((op) => op.op === 'parallel' && op.count <= 4),
    'parallelism bounded, never DoS');
});

test('executor anticipated: CSRF rotation retry, session expiry, eventual consistency', async () => {
  // CSRF: first state-changing step 403s, observe returns a fresh
  // token, retry carries it and succeeds.
  const graph = emptyGraph('csrf-chat');
  const { workflow } = declareCheckout(graph);
  const shop = fakeShop({ vulnerable: false });
  let csrfSeen = [];
  let firstPost = true;
  const csrfTransport = async (url, opts = {}) => {
    const u = new URL(url);
    if (opts.method === 'GET') {
      const res = await shop.transport(url, opts);
      return { ...res, headers: { ...res.headers, 'x-csrf-token': 'fresh-token-1' } };
    }
    csrfSeen.push(opts.headers?.['X-CSRF-Token'] ?? null);
    if (firstPost) {
      firstPost = false;
      return { status: 403, headers: {}, body: JSON.stringify({ error: 'csrf token invalid' }) };
    }
    return shop.transport(url, opts);
  };
  const skipCase = Object.values(graph.logic.cases).find((c) => c.kind === 'skip-step');
  const csrfRun = await runLogicCase('u', 'csrf-chat', {
    workflow: structuredClone(workflow), case: structuredClone(skipCase),
    actors: { A: { headers: { 'X-Actor': 'A' } } }, confirmOwnObject: true,
    assertScope: allowScope, transport: csrfTransport,
    captureEvidenceFn: capture, sleep: async () => {},
  });
  assert.ok(csrfSeen.includes('fresh-token-1'), `csrf retry carried fresh token: ${csrfSeen}`);
  assert.notEqual(csrfRun.verdict, 'inconclusive', JSON.stringify(csrfRun.reasons));

  // Session expiry mid-workflow: inconclusive, never held/violated.
  const shop2 = fakeShop({ vulnerable: true });
  const expiryRun = await runLogicCase('u', 'csrf-chat', {
    workflow: structuredClone(workflow),
    case: structuredClone(Object.values(graph.logic.cases).find((c) => c.kind === 'replay')),
    actors: { A: { headers: { 'X-Actor': 'A' } } }, confirmOwnObject: true,
    assertScope: allowScope,
    transport: async (url, opts = {}) => (new URL(url).pathname === '/api/checkout'
      ? { status: 401, headers: {}, body: '{"error":"session expired"}' }
      : shop2.transport(url, opts)),
    captureEvidenceFn: capture, sleep: async () => {},
  });
  assert.equal(expiryRun.verdict, 'inconclusive');
  assert.equal(expiryRun.blockedReason, 'session-expired');

  // Eventual consistency: after-state briefly inconsistent, converges
  // on re-observation -> held, not a false violation.
  const shop3 = fakeShop({ vulnerable: false });
  let observeCount = 0;
  const eventualRun = await runLogicCase('u', 'csrf-chat', {
    workflow: structuredClone(workflow),
    case: structuredClone(Object.values(graph.logic.cases)
      .find((c) => c.kind === 'parameter-tamper' && c.field === 'total')),
    actors: { A: { headers: { 'X-Actor': 'A' } } }, confirmOwnObject: true,
    assertScope: allowScope,
    transport: async (url, opts = {}) => {
      const res = await shop3.transport(url, opts);
      if (opts.method === 'GET' && res.status === 200) {
        observeCount += 1;
        if (observeCount === 1) {
          const obj = JSON.parse(res.body);
          obj.total = 1; // stale replica
          return { ...res, body: JSON.stringify(obj) };
        }
      }
      return res;
    },
    captureEvidenceFn: capture, sleep: async () => {},
  });
  assert.equal(eventualRun.verdict, 'held', JSON.stringify(eventualRun.reasons));
});

test('inconclusive attempts exhaust to blocked with reason (anti-stall)', () => {
  const graph = emptyGraph('stall-chat');
  const { workflow } = declareCheckout(graph);
  const caseObj = Object.values(graph.logic.cases).find((c) => c.kind === 'replay');
  for (let i = 0; i < 3; i += 1) {
    recordLogicRunIn(graph, workflow.id, caseObj.id, {
      verdict: 'inconclusive', requestsMade: 1,
      reasons: ['session expired for actor A'], invariantResults: [],
      evidenceRefs: [], blockedReason: 'session-expired',
    });
  }
  const after = graph.logic.cases[caseObj.id];
  assert.equal(after.status, 'blocked');
  assert.equal(after.closeBasis, 'inconclusive-exhausted');
  assert.equal(caseAccounted(after), true);
});
