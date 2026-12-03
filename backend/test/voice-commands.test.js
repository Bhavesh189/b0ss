/**
 * Voice-call commands: the agent ends the call ("call kaat de", "bye", "hang
 * up") or mutes the user ("mute me") itself, through voice-only tools.
 * Runs against the mock LLM over the real WebSocket.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { request, auth, signup, base } = t;
let alice;

/** Opens an authed call socket and collects frames until it closes (or timeout). */
async function callSession(token, utterances, { untilClose = true, timeoutMs = 10000, onOpen = null } = {}) {
  const call = await request.post('/v1/calls').set(auth(token)).send({ voiceId: null });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  const closed = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    let sent = 0;
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', token }));
      onOpen?.(ws);
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      frames.push(msg);
      if (msg.type === 'state' && msg.state === 'listening') {
        if (sent < utterances.length) ws.send(JSON.stringify({ type: 'text', text: utterances[sent++] }));
        else if (!untilClose) {
          clearTimeout(timer);
          ws.close();
          resolve(null);
        }
      }
    });
    ws.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code });
    });
    ws.on('error', reject);
  });
  return { frames, closed, callId: call.body.callId };
}

test('setup', async () => {
  alice = await signup('Caller');
});

for (const phrase of ['call kaat de', 'Call cut karo yaar', 'okay bye', 'please hang up', 'call end karo']) {
  test(`"${phrase}" -> goodbye, end_call frame, clean close`, async () => {
    const { frames, closed, callId } = await callSession(alice.token, [phrase]);
    const caption = frames.find((f) => f.type === 'caption' && f.role === 'assistant');
    assert.ok(caption, 'spoke a goodbye');
    assert.match(caption.text, /bye/i);
    const endIdx = frames.findIndex((f) => f.type === 'end_call');
    assert.ok(endIdx > frames.indexOf(caption), 'end_call comes after the goodbye');
    assert.equal(closed?.code, 1000, 'socket closed cleanly');
    // The call record is ended and keeps the transcript.
    const calls = await request.get('/v1/calls').set(auth(alice.token));
    if (calls.status === 200) {
      const rec = (calls.body.items ?? []).find((c) => c.id === callId);
      if (rec) assert.ok(rec.status === 'ended' || rec.endedAt, 'call marked ended');
    }
  });
}

test('ordinary talk does not end the call', async () => {
  const { frames, closed } = await callSession(alice.token, ['what is recon?'], { untilClose: false });
  assert.equal(closed, null);
  assert.ok(!frames.some((f) => f.type === 'end_call'));
  assert.ok(frames.some((f) => f.type === 'caption' && f.role === 'assistant' && /on it/.test(f.text)));
});

test('"mute me" -> confirmation + mute frame, call stays up', async () => {
  const { frames, closed } = await callSession(alice.token, ['mute me please'], { untilClose: false });
  assert.equal(closed, null);
  assert.ok(frames.some((f) => f.type === 'mute' && f.muted === true));
  assert.ok(!frames.some((f) => f.type === 'end_call'));
});

test('voiceReply falls back to a plain hang-up match when the AI fails', async () => {
  const { voiceReply } = await import('../src/services/voice.js');
  const { config } = await import('../src/config/env.js');
  const saved = config.AI_BASE_URL;
  config.AI_BASE_URL = 'http://127.0.0.1:1/v1'; // nothing listens here
  try {
    assert.equal((await voiceReply({ text: 'bye' })).action, 'end_call');
    assert.equal((await voiceReply({ text: 'call kaat do' })).action, 'end_call');
    assert.equal((await voiceReply({ text: 'bye the way, scan api.example.com' })).action, null);
  } finally {
    config.AI_BASE_URL = saved;
  }
});

// ---- idle auto-hangup ----

test('idle watch (fake timers): check-in at 45 s, hang-up 15 s later; speech resets; pause holds', async (t2) => {
  t2.mock.timers.enable({ apis: ['setTimeout'] });
  const { createIdleWatch } = await import('../src/services/voice.js');
  const log = [];
  const w = createIdleWatch({ promptMs: 45000, hangupMs: 15000, onPrompt: () => log.push('prompt'), onHangup: () => log.push('hangup') });
  w.start();
  t2.mock.timers.tick(44000);
  assert.deepEqual(log, []);
  w.userSpoke(); // user said something: back to zero
  w.start();
  t2.mock.timers.tick(44000);
  assert.deepEqual(log, []);
  t2.mock.timers.tick(1000);
  assert.deepEqual(log, ['prompt']);
  // B0SS speaks the check-in (paused), then listens again.
  w.pause();
  t2.mock.timers.tick(60000);
  assert.deepEqual(log, ['prompt'], 'no hang-up while speaking/working/muted');
  w.start();
  t2.mock.timers.tick(14999);
  assert.deepEqual(log, ['prompt']);
  t2.mock.timers.tick(1);
  assert.deepEqual(log, ['prompt', 'hangup']);
  w.start(); // done: never fires again
  t2.mock.timers.tick(120000);
  assert.deepEqual(log, ['prompt', 'hangup']);
});

test('idle call: check-in in the caller\'s language, then bye + end_call {reason: idle}', async () => {
  const { config } = await import('../src/config/env.js');
  const saved = [config.CALL_IDLE_PROMPT_SEC, config.CALL_IDLE_HANGUP_SEC];
  config.CALL_IDLE_PROMPT_SEC = 0.4;
  config.CALL_IDLE_HANGUP_SEC = 0.4;
  try {
    // Speaks Hinglish once, then goes quiet.
    const { frames, closed } = await callSession(alice.token, ['kya scene hai bhai'], { timeoutMs: 8000 });
    const captions = frames.filter((f) => f.type === 'caption' && f.role === 'assistant').map((f) => f.text);
    assert.equal(captions[0], 'Haan bilkul, main dekh raha hoon.');
    assert.equal(captions[1], 'Kuch aur batana hai? Nahi to main call kaat dunga.');
    assert.equal(captions[2], 'Theek hai, call kaat raha hoon. Bye!');
    const end = frames.find((f) => f.type === 'end_call');
    assert.equal(end?.reason, 'idle');
    assert.equal(closed?.code, 1000);
  } finally {
    [config.CALL_IDLE_PROMPT_SEC, config.CALL_IDLE_HANGUP_SEC] = saved;
  }
});

test('idle call: no hang-up while muted; auto hang-up is always on (a client cannot turn it off)', async () => {
  const { config } = await import('../src/config/env.js');
  const saved = [config.CALL_IDLE_PROMPT_SEC, config.CALL_IDLE_HANGUP_SEC];
  config.CALL_IDLE_PROMPT_SEC = 0.3;
  config.CALL_IDLE_HANGUP_SEC = 0.3;
  try {
    // Muted right after connecting: nothing happens.
    const muted = await callSession(alice.token, [], { untilClose: true, timeoutMs: 1500, onOpen: (ws) => ws.send(JSON.stringify({ type: 'mute', muted: true })) });
    assert.equal(muted.closed, null);
    assert.ok(!muted.frames.some((f) => f.type === 'end_call'));
    // Trying to switch it off: the request is accepted (old clients) but ignored.
    const u = await signup('No Hangup');
    const patched = await request.patch('/v1/settings').set(auth(u.token)).send({ callAutoHangup: false, speakingStyle: 'concise' });
    assert.equal(patched.status, 200);
    const read = await request.get('/v1/settings').set(auth(u.token));
    const values = read.body;
    assert.equal(values.callAutoHangup, true);
    assert.equal(values.speakingStyle, 'concise'); // the rest of the patch still applies
    // ...and the call still checks in, then hangs up by itself.
    const off = await callSession(u.token, [], { untilClose: true, timeoutMs: 4000 });
    assert.equal(off.frames.find((f) => f.type === 'end_call')?.reason, 'idle');
    assert.equal(off.closed?.code, 1000);
  } finally {
    [config.CALL_IDLE_PROMPT_SEC, config.CALL_IDLE_HANGUP_SEC] = saved;
  }
});

test('locked settings: withoutLocked() drops callAutoHangup from any patch', async () => {
  const { withoutLocked, LOCKED_SETTINGS } = await import('../src/services/settings.js');
  assert.deepEqual(withoutLocked({ callAutoHangup: false, theme: 'dark' }), { theme: 'dark' });
  assert.equal(LOCKED_SETTINGS.callAutoHangup, true);
});

// ---- language follows the speaker ----

test('voice replies switch language with the caller (English -> Hindi -> Hinglish)', async () => {
  const { frames } = await callSession(alice.token, ['what is recon?', 'मेरे टारगेट का स्कैन शुरू करो', 'accha theek hai, aur kya mila'], { untilClose: false });
  const captions = frames.filter((f) => f.type === 'caption' && f.role === 'assistant').map((f) => f.text);
  assert.deepEqual(captions.slice(0, 3), ['Sure, I am on it.', 'ज़रूर, मैं देखता हूँ।', 'Haan bilkul, main dekh raha hoon.']);
});

test('voiceForLanguage: Devanagari gets a Hindi voice, otherwise the chosen voice', async () => {
  const { voiceForLanguage } = await import('../src/services/voice.js');
  assert.equal(voiceForLanguage('kokoro:af_heart', 'hi'), 'kokoro:hf_alpha');
  assert.equal(voiceForLanguage('kokoro:am_adam', 'hi'), 'kokoro:hm_omega');
  assert.equal(voiceForLanguage('kokoro:af_heart', 'en'), 'kokoro:af_heart');
  assert.equal(voiceForLanguage('kokoro:hf_alpha', 'hinglish'), 'kokoro:hf_alpha');
});

test('teardown', async () => {
  await t.teardown();
});
