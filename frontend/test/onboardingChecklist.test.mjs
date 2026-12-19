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

import { onboardingState } from '../src/features/onboarding/onboardingState.js';
import { readFileSync } from 'node:fs';

const valid = {
  dismissed: false,
  steps: [
    { id: 'account', done: true },
    { id: 'platform', done: false },
    { id: 'hunt', done: false },
    { id: 'finding', done: false },
    { id: 'wallet', done: false },
  ],
  doneCount: 1,
  total: 5,
};

test('onboardingState: valid payload exact, counts recomputed', () => {
  const s = onboardingState(valid);
  assert.deepEqual(s.steps, valid.steps);
  assert.equal(s.doneCount, 1);
  assert.equal(s.total, 5);
  assert.equal(s.dismissed, false);
  assert.equal(s.complete, false);
  assert.deepEqual(s.nextStep, { id: 'platform', done: false });
  // Lying counts never hide or inflate the checklist.
  const lying = onboardingState({ ...valid, doneCount: 99, total: 99 });
  assert.equal(lying.doneCount, 1);
  assert.equal(lying.total, 5);
  assert.equal(lying.complete, false);
});

test('onboardingState: junk never crashes, fabricates done, or dismisses', () => {
  for (const junk of [null, undefined, 42, 'x', [], {}, { steps: 'no' }, { steps: [null, 7, { id: 'nope', done: false }, { id: '__proto__', done: false }] }]) {
    assert.equal(onboardingState(junk), null, JSON.stringify(junk));
  }
  const s = onboardingState({
    dismissed: 'true',
    steps: [
      null,
      { id: 'wallet', done: 'true' },
      { id: 'account', done: 1 },
      { id: 'account', done: true },
      { id: 'hunt', done: true },
      { id: 'unknown', done: false },
    ],
    doneCount: '3',
    total: { x: 1 },
  });
  assert.equal(s.dismissed, false, 'string dismissed must not hide setup');
  assert.deepEqual(s.steps, [
    { id: 'account', done: false },
    { id: 'hunt', done: true },
    { id: 'wallet', done: false },
  ], 'canonical order, duplicates keep first, only exact true is done');
  assert.equal(s.doneCount, 1);
  assert.equal(s.total, 3);
  assert.equal(s.nextStep.id, 'account');
  assert.equal({}.polluted, undefined);
});

test('onboardingState: all exact-done is complete with no next step', () => {
  const s = onboardingState({ dismissed: true, steps: valid.steps.map((x) => ({ ...x, done: true })) });
  assert.equal(s.complete, true);
  assert.equal(s.nextStep, null);
  assert.equal(s.dismissed, true);
});

test('checklist component coerces at the edge and dismiss is single-flight', () => {
  const jsx = readFileSync(new URL('../src/features/onboarding/OnboardingChecklist.jsx', import.meta.url), 'utf8');
  assert.match(jsx, /onboardingState\(state\.data\)/);
  assert.match(jsx, /onboardingState\(next\)/);
  assert.doesNotMatch(jsx, /data\.steps\.filter/);
  assert.match(jsx, /busy\.current/);
});
