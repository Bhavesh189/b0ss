/*
  Cycle 12 frontend: hunt-entry toggle mirror (a hunt command shows
  Non-stop on only with verified scope/target context the client
  knows; no context, button replies, specialist/test turns and
  generic verbs stay off; explicit toggle wins), plan-panel control
  rules, REST supervisor/controls/options calls, tri-state nonStop
  on the wire.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeHuntCommand, effectiveNonStop, detectHuntIntent, hasTargetContext } from '../src/features/chat/huntEntry.js';
import { controlAvailability, spendRoleRows, verdictRows } from '../src/features/warroom/planPanel.js';
import { createChatsApi } from '../src/services/rest/chats.js';
import { createWarRoomApi } from '../src/services/rest/warroom.js';

test('hunt entry mirror: command + known verified context on; no context never claims on', () => {
  const withAssets = { huntProgram: null, assets: [{ identifier: 'app.example.com' }] };
  const withProgram = { huntProgram: { name: 'Example' }, assets: [] };
  for (const text of [
    'hack kar de', 'Hack karo is program ko', 'hunt kar do',
    'program ko test karo', 'pentest karo', 'non-stop hunt chalao',
    'hack this program', 'keep hunting',
  ]) {
    assert.equal(looksLikeHuntCommand(text), true, text);
    // The regression: a bare command with no scope context the client
    // knows about must not display ON — the server stays a normal
    // turn until the program/target is verified.
    assert.equal(effectiveNonStop(null, text), false, `no context: ${text}`);
    assert.equal(effectiveNonStop(null, text, null), false, `unknown scope: ${text}`);
    assert.equal(effectiveNonStop(null, text, { huntProgram: null, assets: [] }), false, `empty scope: ${text}`);
    // Same command with verified scope/program the client has loaded.
    assert.equal(effectiveNonStop(null, text, withAssets), true, `verified scope: ${text}`);
    assert.equal(effectiveNonStop(null, text, withProgram), true, `verified program: ${text}`);
    assert.equal(effectiveNonStop(null, text, { verifiedScope: true }), true, `flag scope: ${text}`);
  }
  // Cycle 18: a fresh program link is NOT context — it is verified in
  // a normal turn first. Only this hunt's already-verified program
  // link counts; an unverified random URL never does.
  assert.equal(effectiveNonStop(null, 'hack kar de https://hackerone.com/example'), false);
  assert.equal(effectiveNonStop(null, 'hack kar de https://hackerone.com/example',
    { huntProgram: { name: 'Example', url: 'https://hackerone.com/example', handle: 'example' }, assets: [] }), true);
  assert.equal(effectiveNonStop(null, 'hack kar de https://evil.example'), false);
  assert.equal(hasTargetContext('hack kar de app.example.com', withAssets.assets), true);
  assert.equal(effectiveNonStop(null, 'hack kar de app.example.com',
    { verifiedProgram: false, verifiedScope: false, assets: withAssets.assets }), true, 'named verified asset');
  assert.equal(effectiveNonStop(null, 'hack kar de app.example.com'), false, 'named but unverified asset');
  // Short go-ahead: only a verified program for this hunt counts,
  // verified assets alone do not (mirrors the server).
  assert.equal(effectiveNonStop(null, 'chalao', withProgram), true);
  assert.equal(effectiveNonStop(null, 'shuru karo', withProgram), true);
  assert.equal(effectiveNonStop(null, 'chalao', withAssets), false);
  assert.equal(effectiveNonStop(null, 'chalao'), false);
});

test('hunt entry mirror: button replies, specialist, test-labelled and generic verbs stay off', () => {
  const fullContext = { huntProgram: { name: 'Example' }, assets: [{ identifier: 'app.example.com' }] };
  for (const text of [
    // Start hunt / Not now button replies, even typed, even with context
    'Start the hunt', 'start hunt', 'Not now',
    // Specialist / sub-agent requests keep normal-turn semantics
    'please use a sub-agent to scan subdomains',
    'sub-agent out-of-scope test: send a sub-agent to fetch the host',
    // Test-labelled turns, including program-link test messages
    'budget test hunt on 127.0.0.1',
    'hunter team test on the demo target http://127.0.0.1/target-page',
    'program link test https://hackerone.com/example-program',
    'program link test hunt https://bugcrowd.com/engagements/acme-bc',
    // Generic verbs / bare nouns are not commands
    'continue the hunt', 'scan subdomains', 'test this code please',
    'test karo', 'scan karo', 'bug bounty hunt', 'start the hunt please bhai test',
    // Ambiguous ordinary chat, negations, quoted phrases
    'explain XSS', 'how to hack a website', 'hello bhai kaise ho',
    'hack mat kar', 'hackathon kab hai', 'what does "hack kar de" mean',
    'mera account hacked yesterday', 'what is bug bounty?',
  ]) {
    assert.equal(looksLikeHuntCommand(text), false, text);
    assert.equal(effectiveNonStop(null, text, fullContext), false, `with context: ${text}`);
    assert.equal(effectiveNonStop(null, text), false, `no context: ${text}`);
  }
  assert.equal(detectHuntIntent('Start the hunt').buttonReply, true);
  assert.equal(detectHuntIntent('budget test hunt on 127.0.0.1').testLabel, true);
  // The imperative test form is a command, not a test label.
  assert.equal(detectHuntIntent('program ko test karo').testLabel, false);
  assert.equal(effectiveNonStop(null, 'test karo is program ko', fullContext), true);
  // Explicit toggle always wins, on or off, context or not.
  assert.equal(effectiveNonStop(false, 'hack kar de', fullContext), false, 'explicit off wins');
  assert.equal(effectiveNonStop(false, 'hack kar de https://hackerone.com/example'), false, 'explicit off wins');
  assert.equal(effectiveNonStop(true, 'hello'), true, 'explicit on wins');
  assert.equal(effectiveNonStop(true, 'Start the hunt'), true, 'explicit on beats button reply');
});

test('plan panel controls follow supervisor state', () => {
  assert.deepEqual(controlAvailability({ running: true, outcome: null, control: { state: null } }),
    { pause: true, resume: false, stop: true });
  assert.deepEqual(controlAvailability({ running: false, outcome: null, control: { state: 'paused-by-user' } }),
    { pause: false, resume: true, stop: true });
  assert.deepEqual(controlAvailability({ running: false, outcome: 'completed', control: { state: null } }),
    { pause: false, resume: false, stop: false });
  assert.deepEqual(controlAvailability(null), { pause: false, resume: false, stop: false });
  const rows = spendRoleRows({ spendByRole: { roles: { workers: { tokens: 10, sharePct: 100, calls: 1, costUsd: 0.01 } } } });
  assert.equal(rows.find((r) => r.role === 'workers').tokens, 10);
  assert.equal(rows.length, 5);
  assert.deepEqual(verdictRows({ verdicts: { byVerdict: { accept: 2, drop: 1 } } }),
    [{ verdict: 'accept', count: 2 }, { verdict: 'drop', count: 1 }]);
});

test('rest: tri-state nonStop, supervisor/controls/options, warroom plan', async () => {
  const calls = [];
  const http = {
    stream: async (url, { body }) => { calls.push({ method: 'stream', url, body }); return {}; },
    get: async (url, opts) => { calls.push({ method: 'get', url, opts }); return {}; },
    post: async (url, body) => { calls.push({ method: 'post', url, body }); return {}; },
    patch: async (url, body) => { calls.push({ method: 'patch', url, body }); return {}; },
  };
  const chats = createChatsApi(http);
  await chats.sendMessage('chat_1', { content: 'hack kar de' }, { onEvent() {} });
  assert.equal('nonStop' in calls.at(-1).body, false, 'untouched toggle sends nothing');
  await chats.sendMessage('chat_1', { content: 'hack kar de', nonStop: false }, { onEvent() {} });
  assert.equal(calls.at(-1).body.nonStop, false, 'explicit off is sent');
  await chats.sendMessage('chat_1', { content: 'hi', nonStop: true, huntOptions: { workerCap: 2 } }, { onEvent() {} });
  assert.equal(calls.at(-1).body.nonStop, true);
  assert.equal(calls.at(-1).body.huntOptions.workerCap, 2);
  await chats.supervisor('chat_1');
  assert.equal(calls.at(-1).url, '/chats/chat_1/supervisor');
  await chats.pause('chat_1');
  assert.equal(calls.at(-1).url, '/chats/chat_1/pause');
  await chats.resume('chat_1');
  assert.equal(calls.at(-1).url, '/chats/chat_1/resume');
  await chats.stop('chat_1');
  assert.equal(calls.at(-1).url, '/chats/chat_1/stop');
  await chats.huntOptions('chat_1', { budgetCapTokens: 50000, workerCap: 2 });
  assert.equal(calls.at(-1).method, 'patch');
  assert.equal(calls.at(-1).url, '/chats/chat_1/hunt-options');
  const warroom = createWarRoomApi(http);
  await warroom.plan('chat_1');
  assert.equal(calls.at(-1).url, '/warroom/plan/chat_1');
});
