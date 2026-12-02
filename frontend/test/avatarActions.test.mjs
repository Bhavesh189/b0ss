// The avatar's action mapping: which tool steps bring the laptop out and
// which ones count as "a bug was found" (cap + gold chain + star-burst).
import test from 'node:test';
import assert from 'node:assert/strict';
import { SCENES, isFindingAction, sceneFor } from '../src/features/avatar/avatarActions.js';

test('report and platform drafts count as a finding; ordinary steps do not', () => {
  for (const a of ['finding', 'write_report', 'draft_platform_report', 'submit_platform_report']) assert.equal(isFindingAction(a), true, a);
  for (const a of [null, undefined, '', 'web_search', 'run_command', 'done', 'error']) assert.equal(isFindingAction(a), false, String(a));
});

test('working steps bring the laptop out; idle, listening and speaking do not', () => {
  assert.equal(SCENES[sceneFor('scanning', 'run_command')].computer, true);
  assert.equal(SCENES[sceneFor('recon', 'find_programs')].computer, true);
  assert.equal(SCENES[sceneFor('writing', 'draft_platform_report')].computer, true);
  assert.equal(sceneFor('thinking', 'request_platform_connect'), 'vault');
  for (const s of ['idle', 'listening', 'speaking']) assert.equal(SCENES[sceneFor(s, 'run_command')].computer, false, s);
});

test('unknown tools fall back to the coarse state', () => {
  assert.equal(sceneFor('searching', 'some_new_tool'), 'search');
  assert.equal(sceneFor('nonsense', null), 'idle');
});
