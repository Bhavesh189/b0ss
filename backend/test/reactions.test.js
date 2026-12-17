/**
 * Message reactions:
 *  - the user reacts to B0SS replies (persist, clear, validation, live sync);
 *  - the reaction is told to the agent exactly once, in the next turn's context;
 *  - B0SS reacts with the react_to_message tool (hunt `reaction` event + live
 *    sync), without a visible "working" step.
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
const NOTE = /The user reacted (\S+) to your earlier message: "([^"]*)"\./;

let alice;
let chatId;
let reply; // first assistant message
let userMsg; // first user message
let device;

test('setup: one turn, messages carry empty reactions', async () => {
  alice = await signup('Alice React');
  device = openDevice(alice.token);
  await device.ready;
  chatId = (await request.post('/v1/chats').set(auth(alice.token)).send({})).body.id;
  const events = await send('hello there');
  assert.ok(events.some((e) => e.type === 'done'));
  const list = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  [userMsg, reply] = list.body.items;
  assert.equal(reply.role, 'assistant');
  for (const m of list.body.items) assert.deepEqual(m.reactions, { user: null, agent: null });
});

test('user reaction: set, live-sync event, persisted', async () => {
  const res = await request.put(`/v1/chats/${chatId}/messages/${reply.id}/reaction`).set(auth(alice.token)).send({ emoji: '🔥' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { ok: true, reactions: { user: '🔥', agent: null } });
  const ev = await waitFor(() => device.events.find((e) => e.type === 'message_reaction' && e.messageId === reply.id), 'message_reaction');
  assert.equal(ev.chatId, chatId);
  assert.deepEqual(ev.reactions, { user: '🔥', agent: null });
  assert.equal(typeof ev.seq, 'number');
  const list = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  assert.equal(list.body.items.find((m) => m.id === reply.id).reactions.user, '🔥');
});

test('user reaction: validation and not found', async () => {
  const put = (messageId, body) => request.put(`/v1/chats/${chatId}/messages/${messageId}/reaction`).set(auth(alice.token)).send(body);
  const onOwn = await put(userMsg.id, { emoji: '👍' });
  assert.equal(onOwn.status, 400);
  assert.equal(onOwn.body.error.code, 'validation');
  const badEmoji = await put(reply.id, { emoji: '💩' });
  assert.equal(badEmoji.status, 400);
  assert.equal(badEmoji.body.error.code, 'validation');
  const extra = await put(reply.id, { emoji: '👍', side: 'agent' });
  assert.equal(extra.status, 400);
  const missing = await put('msg_doesnotexist', { emoji: '👍' });
  assert.equal(missing.status, 404);
  // The user message was not touched by the rejected call.
  const list = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  assert.deepEqual(list.body.items.find((m) => m.id === userMsg.id).reactions, { user: null, agent: null });
});

test('user reaction: clear with null, then set again', async () => {
  const cleared = await request.put(`/v1/chats/${chatId}/messages/${reply.id}/reaction`).set(auth(alice.token)).send({ emoji: null });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body.reactions, { user: null, agent: null });
  const again = await request.put(`/v1/chats/${chatId}/messages/${reply.id}/reaction`).set(auth(alice.token)).send({ emoji: '❤️' });
  assert.deepEqual(again.body.reactions, { user: '❤️', agent: null });
});

test('the reaction note reaches the next turn exactly once', async () => {
  await resetMock();
  await send('next question');
  const turnRequests = (await mockRequests()).filter((r) => Array.isArray(r.tools) && r.tools.length);
  assert.ok(turnRequests.length >= 1);
  const notes = turnRequests[0].messages.filter((m) => NOTE.test(String(m.content)));
  assert.equal(notes.length, 1, 'one note in the turn context');
  const [, emoji, excerpt] = notes[0].content.match(NOTE);
  assert.equal(emoji, '❤️'); // the cleared 🔥 is gone, only the latest reaction is told
  assert.equal(excerpt, reply.content.slice(0, 80));
  // Cycle 18 ordering invariant: history, then the reaction note, then
  // the per-message LANGUAGE directive as the newest system instruction
  // immediately before the user message it governs. The note must not
  // displace LANGUAGE (its quoted excerpt may be in another language),
  // and LANGUAGE must not swallow/duplicate the note.
  const i = turnRequests[0].messages.indexOf(notes[0]);
  assert.match(String(turnRequests[0].messages[i + 1].content), /^\[system\] LANGUAGE for this reply:/);
  assert.equal(turnRequests[0].messages[i + 2].content, 'next question');

  // The turn after that does not get it again.
  await resetMock();
  await send('and another one');
  const later = await mockRequests();
  assert.ok(later.length >= 1);
  assert.ok(later.every((r) => r.messages.every((m) => !NOTE.test(String(m.content)))));
});

test('B0SS reacts with react_to_message: reaction event, no status noise, live sync', async () => {
  const events = await send('Thanks B0SS, that worked!');
  const sent = events.find((e) => e.type === 'user_message').data.message;
  const reaction = events.find((e) => e.type === 'reaction');
  assert.ok(reaction, `reaction event: ${events.map((e) => e.type)}`);
  assert.deepEqual({ ...reaction.data, seq: undefined }, { seq: undefined, messageId: sent.id, side: 'agent', emoji: '🙏' });
  assert.equal(typeof reaction.data.seq, 'number');
  // Quiet tool: no status step and no tool chip for it.
  assert.ok(!events.some((e) => e.type === 'status' && e.data.action === 'react_to_message'));
  assert.ok(!events.some((e) => e.type === 'tool' && /react_to_message/.test(e.data.job?.label ?? '')));
  assert.equal(events.find((e) => e.type === 'done').data.message.content, 'Glad it worked!');

  const list = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  assert.deepEqual(list.body.items.find((m) => m.id === sent.id).reactions, { user: null, agent: '🙏' });
  const ev = await waitFor(() => device.events.find((e) => e.type === 'message_reaction' && e.messageId === sent.id), 'agent message_reaction');
  assert.deepEqual(ev.reactions, { user: null, agent: '🙏' });
});

test('react_to_message: once per message, allowed emoji only, turns only', async () => {
  const { buildTools } = await import('../src/services/tools.js');
  const list = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  const reacted = list.body.items.find((m) => m.reactions.agent === '🙏');
  const fresh = list.body.items.find((m) => m.role === 'user' && !m.reactions.agent);
  const toolFor = (job) => buildTools({ userId: alice.user.id, chatId, job }).find((x) => x.name === 'react_to_message');
  const twice = await toolFor({ kind: 'turn', payload: { userMessageId: reacted.id } }).handler({ emoji: '👍' });
  assert.equal(twice.ok, false);
  const bad = await toolFor({ kind: 'turn', payload: { userMessageId: fresh.id } }).handler({ emoji: '💩' });
  assert.equal(bad.ok, false);
  const sub = await toolFor({ kind: 'subagent', payload: {} }).handler({ emoji: '👍' });
  assert.equal(sub.ok, false);
});

test('status labels: react_to_message is a quiet tool', async () => {
  const { isQuietTool, toolStatus } = await import('../src/services/statusLabel.js');
  assert.equal(isQuietTool('react_to_message'), true);
  assert.equal(isQuietTool('http_fetch'), false);
  assert.equal(toolStatus('react_to_message', { emoji: '🙏' }).label, 'Reacting');
});

test('allowed emoji set is exported', async () => {
  const { REACTION_EMOJI } = await import('../src/services/chats.js');
  assert.deepEqual([...REACTION_EMOJI], ['👍', '❤️', '😂', '😮', '🙏', '🔥', '👀', '✅']);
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
