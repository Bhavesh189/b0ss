/**
 * goalPrompt read the stored goal row raw: an object title prompted
 * "[object Object]", junk target/reason/nextStep were interpolated as-is,
 * and over-long fields blew past the create caps straight into the hunt
 * prompt. markGoalRunning did (runCount ?? 0) + 1 raw, so a string count
 * concatenated ("5" -> "51") and an object count stored garbage.
 * The prompt now reads through toGoal's caps; the counter only counts
 * finite numbers. Valid goals prompt byte-identical to before.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-goal-prompt-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const goals = await import('../src/services/goals.js');
const { userData } = await import('../src/storage/userData.js');

test('valid goal prompts exactly as before', () => {
  const p = goals.goalPrompt({ id: 'goal_abc', title: 'Test staging auth', target: 'staging.example.com', reason: 'saw a lead', nextStep: 'login flow' });
  assert.equal(p, [
    'Goal due: "Test staging auth" (goal id goal_abc).',
    'Target: staging.example.com.',
    'Why: saw a lead',
    'Next step: login flow',
    'Work on it now, inside the program scope. Use update_goal for progress, complete_goal when it is finished, or update_goal with a new runAt if it needs another session.',
  ].join('\n'));
  const bare = goals.goalPrompt({ id: 'goal_x', title: 'Only title' });
  assert.match(bare, /^Goal due: "Only title" \(goal id goal_x\)\.\nWork on it now/);
});

test('junk fields never reach the prompt', () => {
  const p = goals.goalPrompt({ id: { evil: 1 }, title: { x: 1 }, target: ['a'], reason: 42, nextStep: null });
  assert.ok(!p.includes('[object Object]'), p);
  assert.ok(!p.includes('Target:'), p);
  assert.ok(!p.includes('Why:'), p);
  assert.ok(!p.includes('Next step:'), p);
  assert.match(p, /^Goal due: ".+" \(goal id .+\)\./);
});

test('over-long fields are capped at create limits', () => {
  const p = goals.goalPrompt({ id: 'goal_y', title: 't'.repeat(5000), target: 'a'.repeat(5000), reason: 'r'.repeat(5000), nextStep: 'n'.repeat(5000) });
  assert.ok(p.length < 2300, `prompt length ${p.length}`);
});

test('markGoalRunning counts only finite runCount', async () => {
  const uid = 'cccccccccccccccccccccccc';
  await userData(uid).goals.insert({ id: 'goal_junk', title: 'J', status: 'open', runCount: '5' });
  const a = await goals.markGoalRunning(uid, 'goal_junk', { chatId: 'chat_1' });
  assert.equal(a.runCount, 1);
  await userData(uid).goals.patch('goal_junk', { runCount: { n: 9 } });
  const b = await goals.markGoalRunning(uid, 'goal_junk', { chatId: 'chat_2' });
  assert.equal(b.runCount, 1);
  await userData(uid).goals.patch('goal_junk', { runCount: 3 });
  const c = await goals.markGoalRunning(uid, 'goal_junk', { chatId: 'chat_3' });
  assert.equal(c.runCount, 4);
});
