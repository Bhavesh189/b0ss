/**
 * Round r14 (Bhavesh, 2026-12-03):
 *  - message menu "Delete": only the user's own messages, only in their own
 *    hunts, never while a reply is running; other devices hear about it.
 *  - Settings → Connectors: Gmail, WhatsApp, LinkedIn, Instagram, Facebook are
 *    "Coming soon" tiles only (no connect flow, nothing needing app approval).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, readStream } = t;

async function send(token, chatId, content) {
  for (let i = 0; ; i += 1) {
    try {
      return await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content } });
    } catch (err) {
      if (i >= 30 || !/409/.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

/** DELETE, retrying briefly while the worker is still releasing the turn. */
async function del(token, chatId, messageId) {
  for (let i = 0; ; i += 1) {
    const res = await request.delete(`/v1/chats/${chatId}/messages/${messageId}`).set(auth(token));
    if (res.status !== 409 || i >= 30) return res;
    await new Promise((r) => setTimeout(r, 150));
  }
}

test('delete message: own user message goes, replies and other users are refused', async () => {
  const alice = await signup('Alice Delete');
  const bob = await signup('Bob Delete');
  const chatId = (await request.post('/v1/chats').set(auth(alice.token)).send({})).body.id;
  await send(alice.token, chatId, 'please delete me later');
  const list = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  const mine = list.body.items.find((m) => m.role === 'user');
  const reply = list.body.items.find((m) => m.role === 'assistant');
  assert.ok(mine && reply);

  // B0SS's reply can't be deleted
  const onReply = await del(alice.token, chatId, reply.id);
  assert.equal(onReply.status, 400);
  // Someone else's hunt: not found, nothing changes
  const foreign = await del(bob.token, chatId, mine.id);
  assert.equal(foreign.status, 404);

  const ok = await del(alice.token, chatId, mine.id);
  assert.equal(ok.status, 204);
  const after = await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token));
  assert.equal(after.body.items.some((m) => m.id === mine.id), false);
  assert.equal(after.body.items.some((m) => m.id === reply.id), true);

  const again = await del(alice.token, chatId, mine.id);
  assert.equal(again.status, 404);
});

test('connectors: Gmail, WhatsApp, LinkedIn, Instagram, Facebook are coming soon and cannot be connected', async () => {
  const u = await signup('Connector Viewer');
  const res = await request.get('/v1/connectors').set(auth(u.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const items = res.body.items ?? res.body;
  for (const id of ['gmail', 'whatsapp', 'linkedin', 'instagram', 'facebook']) {
    const c = items.find((item) => item.id === id);
    assert.ok(c, `${id} listed`);
    assert.equal(c.availability, 'coming_soon', `${id} is coming soon`);
    const connect = await request.post(`/v1/connectors/${id}/connect`).set(auth(u.token)).send({});
    assert.notEqual(connect.status, 200, `${id} has no connect flow`);
  }
});

test('teardown', async () => {
  const { Job } = await import('../src/db/models/ops.js');
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && (await Job.exists({ status: { $in: ['queued', 'running', 'waiting'] } }))) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 1500)); // memory extraction after the last turn
  await t.teardown();
});
