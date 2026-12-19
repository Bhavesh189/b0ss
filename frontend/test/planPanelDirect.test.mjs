/*
  War Room plan panel direct sections (head, queue, workers, stall
  ladder, budget, completion) over a junk status payload: PlanPanel.jsx
  used to render status.* fields straight to React, so a null queue row
  threw, an object title crashed React ("Objects are not valid as a
  React child"), a null budget reservation threw on .sharePct, and
  duplicate/missing ids made React reuse the wrong row. Row builders
  must coerce everything to renderable text/numbers with unique keys.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planHead, queueRows, activeRows, workerSummary, ladderRows,
  budgetRows, completionRows, reportLanguageName,
} from '../src/features/warroom/planPanel.js';

const leavesOk = (v) => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(leavesOk);
  if (v && typeof v === 'object') return Object.values(v).every(leavesOk);
  return false;
};

test('plan panel direct: head coerces object label/outcome and junk counts', () => {
  const head = planHead({
    chat: { label: { evil: 1 } }, epoch: 'x', tick: -3, running: 1,
    outcome: { code: 1 }, control: { state: ['paused'] }, queueCount: {},
  });
  assert.deepEqual(head, {
    label: '', epoch: 0, tick: 0, running: true,
    outcome: '', controlState: '', queueCount: 0,
  });
  assert.equal(planHead(null).label, '');
  assert.equal(planHead('junk').running, false);
  const good = planHead({
    chat: { label: 'Hunt A' }, epoch: 2, tick: 9, running: false,
    outcome: 'completed', control: { state: 'stopped' }, queueCount: 4,
  });
  assert.deepEqual(good, {
    label: 'Hunt A', epoch: 2, tick: 9, running: false,
    outcome: 'completed', controlState: 'stopped', queueCount: 4,
  });
});

test('plan panel direct: queue/active/worker rows survive null rows, object fields, dup ids', () => {
  const status = {
    queue: [null, { id: 'a', kind: {}, title: { x: 1 }, status: 'queued', attempts: '2', maxAttempts: -1 },
      { id: 'a', kind: 'recon', title: 'Again', status: 'queued', attempts: 1, maxAttempts: 3 }],
    active: 'not-a-list',
    workers: {
      active: {}, retired: -2,
      workers: [null, { id: 'w1', family: 'web', lane: {}, generation: 'x', status: 'running', tokensUsed: {}, tokenSlice: 5000 }],
    },
  };
  const queue = queueRows(status);
  assert.equal(queue.length, 3);
  assert.equal(queue[1].kind, '');
  assert.equal(queue[1].title, '');
  assert.equal(queue[1].attempts, 2);
  assert.equal(queue[1].maxAttempts, 0);
  assert.equal(new Set(queue.map((r) => r.key)).size, 3, 'keys unique despite dup/missing ids');
  assert.deepEqual(activeRows(status), []);

  const workers = workerSummary(status);
  assert.equal(workers.active, 0);
  assert.equal(workers.retired, 0);
  assert.equal(workers.workers.length, 2);
  assert.equal(workers.workers[1].lane, '');
  assert.equal(workers.workers[1].generation, 0);
  assert.equal(workers.workers[1].tokensUsed, 0);
  assert.equal(workers.workers[1].tokenSlice, 5000);
  assert.ok(leavesOk(queue) && leavesOk(workers));
});

test('plan panel direct: ladder, budget and completion rows coerce junk', () => {
  const ladder = ladderRows({
    stallLadder: {
      ladder: [null, { action: 'replan', current: true }, { action: 'replan' }, { action: {} }],
      recent: [null, { at: {}, kind: { x: 1 }, recovery: 'retry' }, { at: 1, kind: 'timeout', recovery: null }],
    },
  });
  assert.equal(ladder.rungs.length, 4);
  assert.equal(ladder.rungs[1].current, true);
  assert.equal(new Set(ladder.rungs.map((r) => r.key)).size, 4);
  assert.equal(ladder.recent.length, 3);
  assert.equal(ladder.recent[1].kind, '');
  assert.equal(ladder.recent[1].recovery, 'retry');
  assert.equal(ladder.recent[2].recovery, '');
  assert.equal(new Set(ladder.recent.map((r) => r.key)).size, 3);

  const budget = budgetRows({
    budget: {
      reservations: {
        planner: null,
        workers: { sharePct: 250, remainingTokens: null, spentTokens: 'x' },
        verify: { sharePct: -5, remainingTokens: {}, spentTokens: 1200 },
      },
      cap: 'junk', low: 'yes',
    },
  });
  assert.equal(budget.reservations.length, 3);
  assert.deepEqual(budget.reservations[0],
    { role: 'planner', sharePct: 0, remainingTokens: 0, spentTokens: 0 });
  assert.equal(budget.reservations[1].sharePct, 100);
  assert.equal(budget.reservations[1].remainingTokens, null, 'null stays unlimited');
  assert.equal(budget.reservations[2].remainingTokens, 0, 'junk remaining is not unlimited');
  assert.equal(budget.cap, null, 'junk cap invents no cap line');
  assert.equal(budget.low, false);
  assert.deepEqual(budgetRows({ budget: { reservations: [1, 2], cap: { remainingTokens: 5, budgetCapTokens: 9 }, low: true } }),
    { reservations: [], cap: { remainingTokens: 5, budgetCapTokens: 9 }, low: true });

  const completion = completionRows({
    completion: {
      items: [null, { code: 'browse', label: { x: 1 }, ok: true, count: {} },
        { code: 'browse', label: 'Browse done', ok: 'yes', count: 3 }],
    },
  });
  assert.equal(completion.length, 3);
  assert.equal(completion[1].label, '');
  assert.equal(completion[1].ok, true);
  assert.equal(completion[1].count, 0);
  assert.equal(completion[2].ok, null, 'non-boolean ok is unknown, not blocked');
  assert.equal(new Set(completion.map((r) => r.key)).size, 3);
  assert.ok(leavesOk(ladder) && leavesOk(budget) && leavesOk(completion));
});

test('plan panel direct: report language name never renders an object', () => {
  assert.equal(reportLanguageName({ activeName: { x: 1 }, activeLanguage: 'hi' }), 'hi');
  assert.equal(reportLanguageName({ activeName: {}, activeLanguage: {} }), 'English');
  assert.equal(reportLanguageName(null), 'English');
  assert.equal(reportLanguageName('junk'), 'English');
  assert.equal(reportLanguageName({ activeName: 'Hindi' }), 'Hindi');
});
