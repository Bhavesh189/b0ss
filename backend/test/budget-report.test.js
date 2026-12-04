/**
 * Infinity round, steps 5c + 5d — a turn that dies on budget:
 *  - 5c: the last completed tool round (here: http_probe) must reach the
 *    agent on the NEXT turn, even though the turn died before the next LLM
 *    call. The results are persisted per hunt when the round lands and
 *    injected into the next turn's transcript.
 *  - 5d: the same budget-killed turn (a normal turn, not non-stop) must
 *    still end with a Library report, using whatever was recorded so far.
 * Mock LLM only; the per-message token cap is lowered to 300 so three mock
 * calls (150 tokens each) exhaust the turn's budget deterministically.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'budget-admin@example.com';
// Monthly free allowance: lets a broke (0-credit) user start a NON-free turn
// once their one free message is used — the allowance turn runs on the
// per-message cap, which is the budget we want to exhaust.
process.env.FREE_MONTHLY_TOKENS = '100000';
const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, signupAdmin, readStream } = t;
const { User } = await import('../src/db/models/account.js');
const { addOwnedAsset } = await import('../src/services/scope.js');
const { userData } = await import('../src/storage/userData.js');
const { readFile } = await import('../src/storage/workspace.js');

async function waitFor(fn, { timeoutMs = 20000, label = 'condition' } = {}) {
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

let admin;
let hunter;
let huntChat;

test('setup: admin + hunter, one free message, hunter broke (0 credits)', async () => {
  admin = await signupAdmin('Budget Admin', 'budget-admin@example.com');
  hunter = await signup('Budget Hunter');
  huntChat = await newChat(hunter.token);
  // One free message per account, and a 300-token per-message cap: mock
  // calls cost 150 tokens each, so the 3rd probe round is the last one the
  // budget turn can afford — its results die with the turn.
  const limits = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ freeMessageLimit: 1, perMessageTokenCap: 300 });
  assert.equal(limits.status, 200, JSON.stringify(limits.body));
  // Broke from here on (the signup balance would make every turn paid with
  // the full 400K hunt budget instead of the 300-token cap).
  await User.updateOne({ _id: hunter.user.id }, { $set: { credits: 0 } });
  await addOwnedAsset(hunter.user.id, { identifier: '127.0.0.1' });
  // Burn the one free message, so the budget turn runs on the monthly
  // allowance instead — a real (non-free) turn on the 300-token cap.
  const hello = await readStream(`/v1/chats/${huntChat}/messages`, hunter.token, { body: { content: 'hello there' } });
  assert.ok(hello.some((e) => e.type === 'done'), 'first turn finished');
});

test('5d: a normal turn killed on budget still ends with a Library report', async () => {
  const events = await readStream(`/v1/chats/${huntChat}/messages`, hunter.token, {
    body: { content: 'budget test hunt on 127.0.0.1' },
  });
  const err = events.find((e) => e.type === 'error');
  assert.ok(err, 'the turn ends with an error frame');
  assert.equal(err.data?.error?.code, 'budget_exceeded', JSON.stringify(err));
  await waitFor(async () => (await request.get(`/v1/chats/${huntChat}`).set(auth(hunter.token))).body.status === 'idle', { label: 'idle after the budget kill' });

  // The partial reply carries the budget summary AND the report link.
  const partial = await waitFor(async () => {
    const m = await lastAssistant(hunter.token, huntChat);
    return m && /Full hunt report saved to the Library/.test(m.content) ? m : null;
  }, { label: 'partial reply with the report link' });
  assert.match(partial.content, /Hunt stopped — balance ran out/);
  const path = partial.content.match(/Full hunt report saved to the Library: (\S+)/)?.[1];
  assert.ok(path, 'report path is in the reply');

  // The report itself exists, is about the hunted target, and lists the probe.
  const md = (await readFile(hunter.user.id, path)).content;
  assert.match(md, /^# Hunt report — 127\.0\.0\.1/m);
  assert.match(md, /^\*\*Target:\*\* 127\.0\.0\.1$/m);
  assert.match(md, /http_probe/);
});

test('5c: the next turn sees the probe results without re-running the probe', async () => {
  // The follow-up needs a balance again (the allowance turn already spent
  // this chat's turn budget); a topped-up account gets a fresh full budget.
  await User.updateOne({ _id: hunter.user.id }, { $set: { credits: 100000 } });
  const events = await readStream(`/v1/chats/${huntChat}/messages`, hunter.token, {
    body: { content: 'continue the hunt' },
  });
  assert.ok(events.some((e) => e.type === 'done'), 'follow-up turn finished');
  const reply = await lastAssistant(hunter.token, huntChat);
  assert.match(reply.content, /I can see the earlier probe results now/);

  // The pending results were taken exactly once: nothing left behind.
  const leftover = await userData(hunter.user.id).pendingToolResults.all();
  assert.deepEqual(leftover, []);
});

test('teardown', async () => {
  await t.teardown();
});
