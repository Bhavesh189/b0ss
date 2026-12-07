// Onboarding checklist: step destinations, the REST client shapes, and the
// i18n keys the checklist needs. No network, no demo data — pure functions
// and a stubbed http client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ONBOARDING_STEP_ORDER, ONBOARDING_STEP_ICONS, stepDestination } from '../src/features/onboarding/steps.js';
import { createOnboardingApi } from '../src/services/rest/onboarding.js';
import en from '../src/i18n/en.js';

test('step order: the five real-data steps, account first', () => {
  assert.deepEqual([...ONBOARDING_STEP_ORDER], ['account', 'platform', 'hunt', 'finding', 'wallet']);
  for (const id of ONBOARDING_STEP_ORDER) assert.ok(ONBOARDING_STEP_ICONS[id], `no icon for ${id}`);
});

test('stepDestination: every undone step goes somewhere real', () => {
  assert.equal(stepDestination('account', { isGuest: true }), '/signup');
  assert.equal(stepDestination('account', { isGuest: false }), null, 'a full account has nothing to do here');
  assert.equal(stepDestination('platform', { isGuest: false }), '/armory');
  assert.equal(stepDestination('hunt', { isGuest: false }), 'composer', 'a hunt starts in the home composer');
  assert.equal(stepDestination('finding', { isGuest: false }), '/war-room');
  assert.equal(stepDestination('wallet', { isGuest: false }), '/settings/wallet');
  assert.equal(stepDestination('nope', { isGuest: false }), null);
});

test('onboarding REST client: get and dismiss hit the right paths', async () => {
  const calls = [];
  const http = {
    get: async (path) => { calls.push(['GET', path]); return { ok: true }; },
    post: async (path, body) => { calls.push(['POST', path, body]); return { ok: true }; },
  };
  const api = createOnboardingApi(http);
  await api.get();
  await api.dismiss(true);
  await api.dismiss(false);
  assert.deepEqual(calls, [
    ['GET', '/onboarding'],
    ['POST', '/onboarding/dismiss', { dismissed: true }],
    ['POST', '/onboarding/dismiss', { dismissed: false }],
  ]);
});

test('i18n: onboarding keys exist for every step', () => {
  const o = en.onboarding;
  assert.equal(typeof o.title, 'string');
  assert.ok(o.title.length > 0);
  assert.match(o.progress, /\{done\}.*\{total\}/);
  assert.ok(o.dismiss.length > 0 && o.showAgain.length > 0);
  for (const id of ONBOARDING_STEP_ORDER) {
    for (const key of ['title', 'hint', 'action']) {
      assert.equal(typeof o[id][key], 'string', `onboarding.${id}.${key}`);
      assert.ok(o[id][key].length > 0);
    }
  }
});

test('i18n: no demo, sample or hype wording anywhere in onboarding copy', () => {
  const text = JSON.stringify(en.onboarding);
  assert.doesNotMatch(text, /demo|sample|fixture|elite|infinity|replaces hunters/i);
});
