/**
 * Full account access + self-knowledge (Bhavesh, 2026-12-18):
 *  - misspelled "reset avtar" is understood and done, exact text never
 *    required (deterministic intent + account_action tool);
 *  - "mera schedule set kar de" creates a real schedule/reminder;
 *  - unknown feature => honest not-available + closest, rename refused
 *    with avatar offered;
 *  - capability registry cannot drift from buildTools();
 *  - isolation: Alice's actions never touch Bob's account;
 *  - destructive actions need confirm.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const { buildTools, runTool } = await import('../src/services/tools.js');
const { executeAccountAction } = await import('../src/services/accountActions.js');
const { checkCapability, CAPABILITIES, capabilityPromptBlock } = await import('../src/services/capabilities.js');
const { detectAvatarIntent, getAvatarState } = await import('../src/services/avatarChange.js');
const { buildSystemPrompt } = await import('../src/services/agent.js');
const { voiceToolsFor } = await import('../src/services/voice.js');

let alice; let bob; let aliceChat;
const call = (user, chatId, args) => {
  const ctx = { userId: user.user.id, chatId, job: null };
  return runTool(ctx, buildTools(ctx), { id: 'tc1', name: 'account_action', arguments: JSON.stringify(args) });
};

test('setup', async () => {
  alice = await signup('Alice');
  bob = await signup('Bob');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Account test' });
  aliceChat = chat.body.id;
});

test('misspelled reset avatar is understood (fuzzy intent)', () => {
  for (const s of ['reset avtar kar de', 'avtar reset karo', 'purana avatar wapas kar do', 'avatar default kar de', 'rest my avater']) {
    assert.equal(detectAvatarIntent(s).kind, 'avatar-reset', s);
  }
  // Discussion/negation still not hijacked.
  assert.equal(detectAvatarIntent('avatar reset mat karo').kind, null);
  assert.equal(detectAvatarIntent('what does reset avatar mean').kind, null);
});

test('account_action avatar_reset + settings + profile + balance just work', async () => {
  const reset = await call(alice, aliceChat, { action: 'avatar_reset' });
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.equal((await getAvatarState(alice.user.id)).active, null);

  const settings = await call(alice, aliceChat, { action: 'settings_update', settings: { theme: 'dark', replyLanguage: 'hinglish' } });
  assert.equal(settings.ok, true, JSON.stringify(settings));
  assert.equal(settings.settings.theme, 'dark');

  const profile = await call(alice, aliceChat, { action: 'profile_name', name: 'Alice B' });
  assert.equal(profile.ok, true, JSON.stringify(profile));
  assert.equal(profile.name, 'Alice B');

  const balance = await call(alice, aliceChat, { action: 'balance' });
  assert.equal(balance.ok, true);
  assert.equal(typeof balance.credits, 'number');
});

test('"mera schedule set kar de": reminder + cron really created, listed, cancelled with confirm', async () => {
  const rem = await call(alice, aliceChat, { action: 'schedule_set', note: 'SEEK hunt check karna', inMinutes: 120 });
  assert.equal(rem.ok, true, JSON.stringify(rem));
  assert.ok(rem.schedule.nextRunAt);

  const cron = await call(alice, aliceChat, { action: 'schedule_set', title: 'Roz subah hunt', prompt: 'Hunt example program', cron: '0 9 * * *' });
  assert.equal(cron.ok, true, JSON.stringify(cron));

  const list = await call(alice, aliceChat, { action: 'schedule_list' });
  assert.ok(list.schedules.length >= 2);

  const noConfirm = await call(alice, aliceChat, { action: 'schedule_cancel', scheduleId: rem.schedule.id });
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.needsConfirm, true);
  const cancelled = await call(alice, aliceChat, { action: 'schedule_cancel', scheduleId: rem.schedule.id, confirm: true });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
});

test('unknown feature honesty + rename refused with avatar closest', async () => {
  const unknown = await executeAccountAction(alice.user.id, { action: 'capability_check', feature: 'mera khana order kar de swiggy se' }, {});
  assert.equal(unknown.available, false);
  assert.match(unknown.instruction, /not available/i);

  const rename = checkCapability('apna naam badal de');
  assert.equal(rename.available, false);
  assert.equal(rename.closest[0].id, 'avatar');

  const sched = checkCapability('mera schedule set kar de');
  assert.equal(sched.available, true);
  assert.equal(sched.capability.id, 'schedule');
  assert.equal(checkCapability('avtar reset').capability.id, 'avatar');
});

test('registry matches real tools; prompts carry self-knowledge; voice always has account_action', async () => {
  const toolNames = new Set(buildTools({ userId: alice.user.id, chatId: aliceChat, job: null }).map((x) => x.name));
  const { ACCOUNT_ACTIONS } = await import('../src/services/accountActions.js');
  for (const cap of CAPABILITIES) {
    for (const named of cap.via.match(/[a-z_]+/g) ?? []) {
      if (!named.includes('_') || ACCOUNT_ACTIONS.includes(named)) continue;
      assert.ok(toolNames.has(named), `${cap.id} names missing tool ${named}`);
    }
  }
  assert.match(capabilityPromptBlock(), /never demand exact wording/);
  const prompt = buildSystemPrompt({ settings: {}, profile: {}, memories: '', scope: { assets: [] }, toggles: {}, userText: 'reset avtar kar de' });
  assert.match(prompt, /account_action/);
  assert.match(prompt, /not available in B0SS yet/);
  const names = voiceToolsFor('reset avtar kar de', { withCallTools: true }).map((x) => x.function.name);
  assert.ok(names.includes('account_action'));
  const plain = voiceToolsFor('kaise ho bhai', { withCallTools: true }).map((x) => x.function.name);
  assert.ok(plain.includes('account_action'), 'account tool always offered on calls');
});

test('isolation: Alice actions never touch Bob', async () => {
  await call(bob, null, { action: 'settings_update', settings: { theme: 'light' } });
  await call(alice, aliceChat, { action: 'settings_update', settings: { theme: 'dark' } });
  const bobSettings = await request.get('/v1/settings').set(auth(bob.token));
  assert.equal(bobSettings.body.theme, 'light');
  const bobList = await executeAccountAction(bob.user.id, { action: 'schedule_list' }, {});
  assert.equal(bobList.schedules.length, 0, 'Bob sees none of Alice schedules');
  const bad = await executeAccountAction(bob.user.id, { action: 'schedule_cancel', scheduleId: 'sch_nope', confirm: true }, {});
  assert.equal(bad.ok, false);
});

test('teardown', async () => { await t.teardown(); });
