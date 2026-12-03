/**
 * Reply to a specific message: replyTo persistence, live sync, server-side
 * snippet, rejection of foreign / unknown ids, and the quoted context in the
 * agent's turn.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, readStream, base } = t;

/** A "second device": an open live-sync stream collecting events. */
function openDevice(token) {
  const controller = new AbortController();
  const events = [];
  const ready = new Promise((resolve, reject) => {
    fetch(`${base}/v1/events/stream`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
      .then(async (res) => {
        if (res.status !== 200) return reject(new Error(`status ${res.status}`));
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) !== -1) {
            const raw = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const type = raw.match(/^event: (.+)$/m)?.[1];
            const data = raw.match(/^data: (.+)$/m)?.[1];
            if (!type || !data) continue;
            events.push({ type, ...JSON.parse(data) });
            if (type === 'hello') resolve();
          }
        }
      })
      .catch((err) => {
        if (err.name !== 'AbortError') reject(err);
      });
  });
  return { events, ready, close: () => controller.abort() };
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Sends a message and reads the turn. `done` can arrive a moment before the worker releases the job: retry a 409 briefly. */
async function send(content) {
  for (let i = 0; ; i += 1) {
    try {
      return await readStream(`/v1/chats/${chatId}/messages`, alice.token, { body: { content } });
    } catch (err) {
      if (i >= 30 || !/409/.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

const mockRequests = async () => (await fetch(`http://127.0.0.1:${Number(process.env.TEST_PORT_BASE || 11434)}/__requests`)).json();
const resetMock = () => fetch(`http://127.0.0.1:${Number(process.env.TEST_PORT_BASE || 11434)}/__reset`, { method: 'POST' });

/** Like send(), with extra body fields. */
async function send2(content, extra) {
  for (let i = 0; ; i += 1) {
    try {
      return await readStream(`/v1/chats/${chatId}/messages`, alice.token, { body: { content, ...extra } });
    } catch (err) {
      if (i >= 30 || !/409/.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

const QUOTE = /^\[The user is replying to (your|their own) earlier message: "([^"]*)"\]\n/;

let alice;
let chatId;
let otherChatId;
let device;
let first; // first user message
let reply; // first assistant message

test('setup: one turn', async () => {
  alice = await signup('Alice Reply');
  device = openDevice(alice.token);
  await device.ready;
  chatId = (await request.post('/v1/chats').set(auth(alice.token)).send({})).body.id;
  otherChatId = (await request.post('/v1/chats').set(auth(alice.token)).send({})).body.id;
  await send('hello there');
  const list = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  [first, reply] = list.body.items;
  assert.equal(reply.role, 'assistant');
  assert.equal(first.replyTo, undefined);
});

test('reply to B0SS: stored, listed, live-synced, and told to the agent', async () => {
  await resetMock();
  const events = await send2('what about that?', { replyToId: reply.id });
  const sent = events.find((e) => e.type === 'user_message').data.message;
  const { replySnippet } = await import('../src/services/chats.js');
  assert.deepEqual(sent.replyTo, { messageId: reply.id, role: 'assistant', snippet: replySnippet(reply.content) });

  const list = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  const stored = list.body.items.find((m) => m.id === sent.id);
  assert.deepEqual(stored.replyTo, sent.replyTo);
  assert.equal(stored.content, 'what about that?');

  const ev = await waitFor(() => device.events.find((e) => e.type === 'message_added' && e.message?.id === sent.id), 'message_added');
  assert.deepEqual(ev.message.replyTo, sent.replyTo);

  const turn = (await mockRequests()).filter((r) => Array.isArray(r.tools) && r.tools.length)[0];
  const last = turn.messages.filter((m) => m.role === 'user').at(-1);
  const q = String(last.content).match(QUOTE);
  assert.ok(q, `quoted context in the turn: ${last.content}`);
  assert.equal(q[1], 'your');
  assert.equal(q[2], sent.replyTo.snippet);
  assert.ok(last.content.endsWith('what about that?'));
});

test('snippet: server-side, one line, at most 160 chars, from the stored text', async () => {
  const long = `line one\n\n${'x'.repeat(300)}`;
  await send(long);
  const list = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  const longMsg = list.body.items.find((m) => m.content === long);
  const events = await send2('replying to my own long one', { replyToId: longMsg.id });
  const sent = events.find((e) => e.type === 'user_message').data.message;
  assert.equal(sent.replyTo.role, 'user');
  assert.ok(sent.replyTo.snippet.length <= 160, `length ${sent.replyTo.snippet.length}`);
  assert.ok(sent.replyTo.snippet.startsWith('line one xxx'));
  assert.ok(sent.replyTo.snippet.endsWith('…'));
  assert.ok(!/\n/.test(sent.replyTo.snippet));

  const { replySnippet } = await import('../src/services/chats.js');
  assert.equal(replySnippet('  short   text \n'), 'short text');
  assert.equal(replySnippet('a'.repeat(160)), 'a'.repeat(160));
  assert.equal(replySnippet('a'.repeat(161)).length, 160);
});

test('a client snippet is never accepted; foreign and unknown ids are 400', async () => {
  const post = (cid, body) => request.post(`/v1/chats/${cid}/messages`).set(auth(alice.token)).send(body);
  const fake = await post(chatId, { content: 'hi', replyTo: { messageId: reply.id, role: 'assistant', snippet: 'forged' } });
  assert.equal(fake.status, 400);
  const unknown = await post(chatId, { content: 'hi', replyToId: 'msg_doesnotexist' });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.code, 'validation');
  // A message from another hunt of the same user
  const foreign = await post(otherChatId, { content: 'hi', replyToId: reply.id });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.error.code, 'validation');
  const badFormat = await post(chatId, { content: 'hi', replyToId: 'not-an-id' });
  assert.equal(badFormat.status, 400);
  const queued = await request.post(`/v1/chats/${otherChatId}/inputs`).set(auth(alice.token)).send({ content: 'hi', replyToId: reply.id });
  assert.equal(queued.status, 400);
  // Another account cannot quote into its own hunt with alice's id either
  const bob = await signup('Bob Reply');
  const bobChat = (await request.post('/v1/chats').set(auth(bob.token)).send({})).body.id;
  const cross = await request.post(`/v1/chats/${bobChat}/messages`).set(auth(bob.token)).send({ content: 'hi', replyToId: reply.id });
  assert.equal(cross.status, 400);
  // Nothing was written by the rejected calls
  const other = await request.get(`/v1/chats/${otherChatId}/messages`).set(auth(alice.token));
  assert.equal(other.body.items.length, 0);
});

test('an edit cannot quote a message it removes', async () => {
  const list = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  const items = list.body.items;
  const lastUser = [...items].reverse().find((m) => m.role === 'user');
  const after = items[items.length - 1];
  const res = await request.post(`/v1/chats/${chatId}/messages`).set(auth(alice.token)).send({ content: 'edited', editOf: lastUser.id, replyToId: after.id });
  assert.equal(res.status, 400);
  const again = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  assert.equal(again.body.items.length, items.length, 'nothing truncated');
});

test('teardown', async () => {
  device?.close();
  // Let the last turn's background work (memory extraction) finish before Mongo goes away.
  const { Job } = await import('../src/db/models/ops.js');
  await waitFor(async () => !(await Job.exists({ status: { $in: ['queued', 'running', 'waiting'] } })), 'jobs idle');
  await waitFor(async () => (await mockRequests()).some((r) => r.messages?.[0]?.content?.includes('Extract durable facts')), 'memory extraction', 5000).catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  await t.teardown();
});
