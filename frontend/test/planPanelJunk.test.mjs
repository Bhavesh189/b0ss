/*
  War Room plan panel helpers over a junk status payload (older build,
  partial response, torn row): a null row in any list must not take the
  whole War Room down, counts/percentages stay in range, and object
  values never reach React as a child or print as "[object Object]".
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  browseRows, frontierRows, authzRows, logicRows, governorRows,
  contextCostRows, optionsRows, pctOf, spendRoleRows, verdictRows,
} from '../src/features/warroom/planPanel.js';

test('plan panel: null/junk rows in lists render as empty rows, never throw', () => {
  const browse = browseRows({ browseFirst: { required: true, hosts: [null, 'x', { asset: 'a.example.com', flowKinds: [null, {}, 'login'] }] } });
  assert.equal(browse.hosts.length, 3);
  assert.equal(browse.hosts[2].asset, 'a.example.com');
  assert.deepEqual(browse.hosts[2].flowKinds, ['login']);

  const frontier = frontierRows({ depth: { frontier: { total: 2, next: [null, { assetKey: 'k' }] } } });
  assert.equal(frontier.next[1].assetKey, 'k');

  const authz = authzRows({ depth: { authz: { resources: 1, next: [null] } } });
  assert.equal(authz.next[0].method, '');

  const logic = logicRows({ businessLogic: { present: true, next: [undefined] } });
  assert.equal(logic.next[0].kind, '');

  const governor = governorRows({ governor: { known: true, hosts: [null, { host: 'h.example.com', braked: true }] } });
  assert.equal(governor.hosts[0].host, 'h.example.com', 'braked host still first past a null row');
});

test('plan panel: percentages and counts stay in range', () => {
  assert.equal(pctOf(20, 10), 100);
  assert.equal(pctOf(-5, 10), 0);
  assert.equal(pctOf('x', 10), 0);
  assert.equal(pctOf(1, -10), null);
  const browse = browseRows({ browseFirst: { required: true, accountedHosts: -3, totalHosts: 4, hosts: 'not-a-list' } });
  assert.equal(browse.accountedHosts, 0);
  assert.equal(browse.hostsTruncated, 0, 'a junk hosts value invents no truncation note');
});

test('plan panel: verdict and spend rows coerce junk instead of rendering it', () => {
  assert.deepEqual(
    verdictRows({ verdicts: { byVerdict: { accept: 2, drop: 'x', hold: -3 } } }),
    [{ verdict: 'accept', count: 2 }, { verdict: 'drop', count: 0 }, { verdict: 'hold', count: 0 }]);
  assert.deepEqual(verdictRows({ verdicts: { byVerdict: [1, 2] } }), []);

  const [planner] = spendRoleRows({
    spendByRole: { roles: { planner: { tokens: {}, sharePct: 250, calls: -1, costUsd: 'x' } } },
  });
  assert.deepEqual(planner, { role: 'planner', tokens: 0, sharePct: 100, calls: 0, costUsd: 0 });
});

test('plan panel: object values never become labels, phase or provider counts', () => {
  const options = optionsRows({ availableActions: [{ available: true, label: {} }, { available: true, label: 'Retry' }] });
  assert.deepEqual(options.labels, ['Retry']);

  const frontier = frontierRows({ depth: { frontier: { phase: {}, total: 1 } } });
  assert.equal(frontier.phase, null);
  assert.equal(frontierRows({ depth: { frontier: { phase: 1, total: 1 } } }).phase, '1');

  const cost = contextCostRows({
    contextCost: { known: true, providerPromptTokens: {}, providerCompletionTokens: -5, promptCompletionRatio: 'x', sections: [] },
  });
  assert.equal(cost.providerPromptTokens, null);
  assert.equal(cost.providerCompletionTokens, 0);
  assert.equal(cost.promptCompletionRatio, null);
  assert.deepEqual(cost.sections, []);
});
