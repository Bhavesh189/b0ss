/**
 * Round 6: the avatar panel's hunt steps and call turn-taking.
 *  - stepsFromEvents (pure) and GET /v1/chats/:id/steps (rebuilt from the log)
 *  - isLikelyEcho / estimateSpeechMs (pure)
 *  - the voice socket: echo of B0SS's own line is ignored, barge-in stops it
 *    and it listens, a newer utterance while thinking wins, and a call
 *    opened from a hunt saves its turns into that same hunt.
 * Mock LLM only; no real AI.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { setup } from './helpers/setup.js';

process.env.ADMIN_EMAILS = 'stepper-admin@example.com'; // unlimited call turns
const t = await setup({ startWorker: false });
// After setup: config reads env at import time
const { stepsFromEvents, REPLY_STEP } = await import('../src/services/huntSteps.js');
const { isLikelyEcho, normalizeSpeech, estimateSpeechMs } = await import('../src/services/voiceTurns.js');
const { request, auth, signupAdmin, base } = t;
const { appendEvent } = await import('../src/storage/eventLog.js');
let alice;

const ev = (seq, type, data = {}) => ({ seq, type, data, at: `2026-12-02T18:00:${String(seq).padStart(2, '0')}Z` });

test('setup', async () => {
  alice = await signupAdmin('Stepper', 'stepper-admin@example.com'); // unlimited messages: several call turns below
});

test('stepsFromEvents: a finished turn, dedupe, reply step, all done', () => {
  const { items, running } = stepsFromEvents([
    ev(1, 'user_message', { content: 'hunt example.com' }),
    ev(2, 'status', { state: 'thinking', label: 'Hunting on example.com', action: 'think' }),
    ev(3, 'status', { state: 'recon', label: 'Recon on example.com', action: 'http_fetch' }),
    ev(4, 'tool', { name: 'http_fetch' }),
    ev(5, 'status', { state: 'recon', label: 'Recon on example.com', action: 'http_fetch' }),
    ev(6, 'status', { state: 'scanning', label: 'Scanning ports on example.com', action: 'run_command' }),
    ev(7, 'delta', { text: 'Found' }),
    ev(8, 'delta', { text: ' it' }),
    ev(9, 'status', { state: 'idle' }),
    ev(10, 'done', {}),
  ]);
  assert.equal(running, false);
  assert.deepEqual(items.map((s) => s.text), ['Hunting on example.com', 'Recon on example.com', 'Scanning ports on example.com', REPLY_STEP]);
  assert.ok(items.every((s) => s.status === 'done'));
  assert.ok(items.every((s) => s.turn === 1));
});

test('stepsFromEvents: running turn keeps its last step active; errors and cancels', () => {
  const live = stepsFromEvents([
    ev(1, 'user_message'),
    ev(2, 'status', { state: 'recon', label: 'Recon on a.com' }),
    ev(3, 'status', { state: 'scanning', label: 'Fuzzing paths on a.com' }),
  ]);
  assert.equal(live.running, true);
  assert.deepEqual(live.items.map((s) => s.status), ['done', 'active']);

  const failed = stepsFromEvents([ev(1, 'user_message'), ev(2, 'status', { state: 'recon', label: 'Recon' }), ev(3, 'error', { error: { code: 'provider_error' } })]);
  assert.equal(failed.items[0].status, 'error');
  const stopped = stepsFromEvents([ev(1, 'user_message'), ev(2, 'status', { state: 'recon', label: 'Recon' }), ev(3, 'error', { error: { code: 'cancelled' } })]);
  assert.equal(stopped.items[0].status, 'stopped');

  // Two turns stack, but a step repeating an earlier one moves to the end
  // (no duplicate cards); unlabeled/idle statuses are not steps.
  const two = stepsFromEvents([
    ev(1, 'user_message'), ev(2, 'status', { state: 'recon', label: 'A' }), ev(3, 'status', { state: 'thinking', label: '' }), ev(4, 'done'),
    ev(5, 'user_message'), ev(6, 'status', { state: 'recon', label: 'A' }), ev(7, 'done'),
  ]);
  assert.deepEqual(two.items.map((s) => [s.turn, s.text]), [[2, 'A']]);
  assert.equal(stepsFromEvents([], {}).items.length, 0);
  assert.equal(stepsFromEvents(Array.from({ length: 30 }, (_, i) => ev(i + 1, 'status', { state: 'recon', label: `S${i}` })), { max: 10 }).items.length, 10);
});

test('GET /chats/:id/steps rebuilds from the hunt log; a dead run shows stopped; other users get 404', async () => {
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Steps' });
  assert.equal(chat.status, 201);
  const uid = alice.user.id;
  await appendEvent(uid, chat.body.id, 'user_message', { content: 'recon example.com' });
  await appendEvent(uid, chat.body.id, 'status', { state: 'recon', label: 'Recon on example.com', action: 'http_fetch' });
  await appendEvent(uid, chat.body.id, 'status', { state: 'scanning', label: 'Scanning ports on example.com', action: 'run_command' });
  const res = await request.get(`/v1/chats/${chat.body.id}/steps`).set(auth(alice.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.items.map((s) => [s.text, s.status]), [['Recon on example.com', 'done'], ['Scanning ports on example.com', 'stopped']]);
  assert.equal(res.body.running, false);
  await appendEvent(uid, chat.body.id, 'done', {});
  const after = await request.get(`/v1/chats/${chat.body.id}/steps`).set(auth(alice.token));
  assert.equal(after.body.items.at(-1).status, 'done');

  const bob = await t.signup('Other');
  const denied = await request.get(`/v1/chats/${chat.body.id}/steps`).set(auth(bob.token));
  assert.equal(denied.status, 404);
});

test('isLikelyEcho: pieces of what B0SS just said are echo; real replies are not', () => {
  const now = 10_000;
  const spoken = [{ text: 'Sure, I am on it. Starting recon on example.com now.', startedAt: 8000, endsAt: 12_000 }];
  assert.equal(isLikelyEcho('sure i am on it', spoken, now), true);
  assert.equal(isLikelyEcho('starting recon on example.com', spoken, now), true);
  assert.equal(isLikelyEcho('Sure', spoken, now), true); // exact short piece
  assert.equal(isLikelyEcho('no stop, check the login page instead', spoken, now), false);
  assert.equal(isLikelyEcho('haan', spoken, now), false);
  // Long after B0SS stopped talking the same words are the user's own
  assert.equal(isLikelyEcho('sure i am on it', spoken, 20_000), false);
  assert.equal(isLikelyEcho('', spoken, now), false);
  assert.equal(normalizeSpeech('  Hello,  WORLD!! '), 'hello world');
  assert.equal(normalizeSpeech('ठीक है।'), 'ठीक है');
  assert.ok(estimateSpeechMs('hi') >= 1200);
  assert.ok(estimateSpeechMs('x'.repeat(10_000)) <= 45000);
});

/** Opens a call socket (optionally tied to a hunt) and gives helpers to drive it. */
async function openCall(token, { chatId, caps = ['playback'] } = {}) {
  const call = await request.post('/v1/calls').set(auth(token)).send({ voiceId: null, ...(chatId && { chatId }) });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    frames.push(msg);
    for (const w of [...waiters]) if (w.match(msg)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(msg);
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token, caps }));
  const next = (match, ms = 5000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for a frame')), ms);
    waiters.push({ match, resolve: (m) => { clearTimeout(timer); resolve(m); } });
  });
  const sendJson = (obj) => ws.send(JSON.stringify(obj));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return { ws, frames, next, send: sendJson, sleep, callId: call.body.callId };
}

const isState = (s) => (f) => f.type === 'state' && f.state === s;

test('call: B0SS waits for playback, ignores its own echo, and barge-in stops it', async () => {
  const c = await openCall(alice.token);
  await c.next(isState('listening'));
  c.send({ type: 'text', text: 'what is recon?' });
  const reply = await c.next((f) => f.type === 'caption' && f.role === 'assistant');
  assert.equal(reply.text, 'Sure, I am on it.');
  assert.equal(reply.speak, true, 'no server TTS: the client voices it');
  // Still speaking (client has not finished playback): no listening yet
  await c.sleep(150);
  assert.ok(!c.frames.slice(c.frames.indexOf(reply)).some(isState('listening')));

  // The mic picks up B0SS's own words: ignored, no new user turn
  const before = c.frames.filter((f) => f.type === 'caption' && f.role === 'user').length;
  c.send({ type: 'text', text: 'sure I am on it' });
  await c.sleep(200);
  assert.equal(c.frames.filter((f) => f.type === 'caption' && f.role === 'user').length, before, 'echo was not taken as the user');
  // Audio chunks while it speaks are dropped (no crash, nothing transcribed)
  c.ws.send(Buffer.alloc(64));

  // The user talks over B0SS: it stops and listens
  c.send({ type: 'barge_in' });
  await c.next(isState('listening'));

  // Then answers the user's real sentence after they finish
  c.send({ type: 'text', text: 'check the login page instead' });
  const second = await c.next((f) => f.type === 'caption' && f.role === 'assistant');
  assert.ok(second.text);
  c.send({ type: 'playback', state: 'end' });
  await c.next(isState('listening'));
  c.ws.close();
});

test('call: talking over B0SS with a real sentence interrupts it and that sentence is answered', async () => {
  const c = await openCall(alice.token);
  await c.next(isState('listening'));
  c.send({ type: 'text', text: 'what is recon?' });
  await c.next((f) => f.type === 'caption' && f.role === 'assistant');
  c.send({ type: 'text', text: 'wait, look at the admin panel first' });
  const user = await c.next((f) => f.type === 'caption' && f.role === 'user');
  assert.equal(user.text, 'wait, look at the admin panel first');
  const answer = await c.next((f) => f.type === 'caption' && f.role === 'assistant');
  assert.ok(answer.text);
  c.ws.close();
});

test('call from a hunt: same conversation, turns saved into that hunt; someone else\'s hunt is refused', async () => {
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Voice hunt' });
  const c = await openCall(alice.token, { chatId: chat.body.id });
  await c.next(isState('listening'));
  c.send({ type: 'text', text: 'what is recon?' });
  await c.next((f) => f.type === 'caption' && f.role === 'assistant');
  c.send({ type: 'playback', state: 'end' });
  await c.next(isState('listening'));
  c.ws.close();
  await c.sleep(150);
  const msgs = await request.get(`/v1/chats/${chat.body.id}/messages`).set(auth(alice.token));
  assert.equal(msgs.status, 200);
  const texts = (msgs.body.items ?? []).map((m) => `${m.role}:${m.content}`);
  assert.ok(texts.includes('user:what is recon?'), texts.join(' | '));
  assert.ok(texts.includes('assistant:Sure, I am on it.'), texts.join(' | '));

  const bob = await t.signup('Intruder');
  const res = await request.post('/v1/calls').set(auth(bob.token)).send({ voiceId: null, chatId: chat.body.id });
  assert.equal(res.status, 404);
});

test('old clients (no playback caps) still go straight back to listening', async () => {
  const c = await openCall(alice.token, { caps: [] });
  await c.next(isState('listening'));
  c.send({ type: 'text', text: 'what is recon?' });
  await c.next((f) => f.type === 'caption' && f.role === 'assistant');
  await c.next(isState('listening'));
  c.ws.close();
});

test('teardown', async () => {
  await t.teardown();
});
