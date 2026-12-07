/**
 * Hunter-team round: the parent spawns two specialists (Recon + Injection),
 * each posts a "what if I change this?" lead to the shared board, and the
 * parent then lists the board, escalates the strongest lead, and chains the
 * two leads into one bigger impact. Mock LLM only, no real AI calls, no
 * real hunts. One integration hunt (plain turn, NOT non-stop).
 *
 * Depends on builder B's backend/src/services/huntBoard.js (listLeads and
 * the board tools). If that module is missing, the board steps fail at call
 * time and this test reports the gap instead of passing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'hunt-admin@example.com';
const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, signupAdmin, readStream } = t;
const { addOwnedAsset } = await import('../src/services/scope.js');
const { getGraph } = await import('../src/services/warroom.js');

// The mock target page lives on the HackerOne mock (TEST_PORT_BASE + 1).
const PB = Number(process.env.TEST_PORT_BASE || 11434);
const TARGET = `http://127.0.0.1:${PB + 1}/target-page`;

async function waitFor(fn, { timeoutMs = 30000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
const newChat = async (token) => (await request.post('/v1/chats').set(auth(token)).send({})).body.id;
const messages = async (token, chatId) => (await request.get(`/v1/chats/${chatId}/messages`).set(auth(token))).body.items;
const lastAssistant = async (token, chatId) =>
  [...(await messages(token, chatId))].reverse().find((m) => m.role === 'assistant');
const huntLog = async (adminToken, userId, chatId) =>
  (await request.get(`/v1/admin/hunt-logs/${userId}/${chatId}`).set(auth(adminToken))).body.entries;

let admin;
let hunter;

test('setup: admin + hunter, owned asset, free message burned', async () => {
  admin = await signupAdmin('Team Admin', 'hunt-admin@example.com');
  hunter = await signup('Team Hunter');
  await addOwnedAsset(hunter.user.id, { identifier: '127.0.0.1' });
  const chatId = await newChat(hunter.token);
  const stream = readStream(`/v1/chats/${chatId}/messages`, hunter.token, { body: { content: 'hello there' } });
  const events = await stream;
  assert.ok(events.some((e) => e.type === 'done'), 'first turn finished');
});

test('hunter team: specialists post leads, parent escalates and chains them', async () => {
  // The board module is builder B's: fail here with a clear gap message
  // when it has not landed yet, instead of failing inside the hunt.
  let listLeads;
  try {
    ({ listLeads } = await import('../src/services/huntBoard.js'));
  } catch (err) {
    assert.fail(`huntBoard.js is missing (builder B has not landed yet): ${err.message}`);
  }
  const chatId = await newChat(hunter.token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: `hunter team test on the demo target ${TARGET}` },
    timeoutMs: 240000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => (await request.get(`/v1/chats/${chatId}`).set(auth(hunter.token))).body.status === 'idle', { label: 'idle after the hunt', timeoutMs: 120000 });
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /Hunter team done/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /Hunter team done/, 'parent summarised the chain');
  assert.match(reply.content, /internal admin API/, 'summary names the chained impact');

  const leads = await listLeads(hunter.user.id, chatId);
  assert.ok(leads.length >= 2, `both specialists posted a lead: ${leads.length} on the board`);
  const titles = leads.map((l) => l.title ?? '');
  assert.ok(titles.some((x) => /internal API/i.test(x)), 'the Recon lead is on the board');
  assert.ok(titles.some((x) => /Reflected input/i.test(x)), 'the Injection lead is on the board');
  const worked = leads.filter((l) => ['escalated', 'chained'].includes(l.status));
  assert.ok(worked.length >= 2, `at least 2 leads were escalated/chained: ${worked.length}`);

  const graph = await getGraph(hunter.user.id);
  assert.ok(graph.chains.some((c) => /internal API/i.test(c.title ?? '')), 'the chain is in the War Room graph');

  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  assert.ok(entries.some((e) => e.kind === 'lead-chain'), 'a lead-chain entry is in the hunt log');
});

test('teardown', async () => {
  await t.teardown();
});
