/*
  War Room over a junk payload: WarRoomPage rendered API fields straight
  to React, so a null node row threw in layout/grouping, an object label
  crashed the screen, a string cvssScore crashed on .toFixed(), junk
  type/severity/relation/status became made-up CSS classes and i18n
  keys, non-array targets/steps/cells/items threw on .map/.reduce,
  duplicate/missing ids reused another row, a junk chatId built a
  broken /chat route, and rows without a usable id still fired
  delete/confirm at the API. Row builders must coerce everything to
  renderable values with unique ids; enums whitelisted; dates only
  real ISO; actions only on a real first-seen id.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nodeRow, nodeRows, graphView, removeNodeFromGraph, mergeChain,
  timelineRows, huntOptions, authzView, findingsView, cvssResult, countOrZero,
} from '../src/features/warroom/warroomRows.js';
import { layoutGraph } from '../src/features/warroom/layout.js';

const leavesOk = (v) => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(leavesOk);
  if (v && typeof v === 'object') return Object.values(v).every(leavesOk);
  return false;
};

test('warroom graph: junk payload shapes render empty, never throw', () => {
  for (const junk of [null, undefined, 42, 'x', {}, { targets: {}, nodes: 'x', edges: 7, chains: null },
    { targets: [null], nodes: [null, 7, 's', []], edges: [null], chains: [null] }]) {
    const view = graphView(junk);
    assert.ok(leavesOk(view), JSON.stringify(view));
    assert.ok(Array.isArray(view.targets) && Array.isArray(view.nodes));
    assert.ok(Array.isArray(view.edges) && Array.isArray(view.chains));
  }
  assert.deepEqual(graphView(null), { targets: [], nodes: [], edges: [], chains: [] });
  assert.equal(nodeRow(null).type, 'asset');
  assert.equal(nodeRow(null).idUsable, false);
});

test('warroom nodes: object fields coerced, enums whitelisted', () => {
  const row = nodeRow({
    id: 'node_1', type: 'constructor', label: { x: 1 }, target: ['a'],
    severity: 'pwned', status: { s: 1 }, evidence: 42, chatId: '../etc',
    cvssVector: {}, cvssScore: '7.5', cvssSeverity: 'banana',
    fileIds: ['file_a', '../x', 7, null], createdAt: 'not-a-date', updatedAt: '2026-12-19T10:00:00Z',
  });
  assert.equal(row.id, 'node_1');
  assert.equal(row.idUsable, true);
  assert.equal(row.type, 'asset');
  assert.equal(row.label, '');
  assert.equal(row.target, null);
  assert.equal(row.severity, null);
  assert.equal(row.status, null);
  assert.equal(row.evidence, '42');
  assert.equal(row.chatId, null);
  assert.equal(row.cvssVector, null);
  assert.equal(row.cvssScore, null); // string score must not reach .toFixed()
  assert.equal(row.cvssSeverity, null);
  assert.deepEqual(row.fileIds, ['file_a']);
  assert.equal(row.createdAt, null);
  assert.equal(row.updatedAt, '2026-12-19T10:00:00Z');
});

test('warroom nodes: real finding keeps severity, score and derived cvss severity', () => {
  const row = nodeRow({
    id: 'node_2', type: 'finding', label: 'IDOR', severity: 'high', status: 'suspected',
    chatId: 'chat_9', cvssVector: 'CVSS:3.1/AV:N', cvssScore: 7.5, cvssSeverity: 'junk',
  });
  assert.equal(row.type, 'finding');
  assert.equal(row.severity, 'high');
  assert.equal(row.status, 'suspected');
  assert.equal(row.chatId, 'chat_9');
  assert.equal(row.cvssScore, 7.5);
  assert.equal(row.cvssSeverity, 'high'); // derived from score, never a made-up key
  assert.equal(nodeRow({ cvssScore: 11 }).cvssScore, null);
  assert.equal(nodeRow({ cvssScore: -1 }).cvssScore, null);
  assert.equal(nodeRow({ cvssScore: 0 }).cvssSeverity, 'none');
});

test('warroom nodes: duplicate/missing ids get unique synthetic ids, actions off', () => {
  const rows = nodeRows([{ id: 'node_1', label: 'a' }, { id: 'node_1', label: 'b' }, { label: 'c' }, { id: 'row-2', label: 'd' }]);
  assert.equal(new Set(rows.map((r) => r.id)).size, 4);
  assert.deepEqual(rows.map((r) => r.idUsable), [true, false, false, true]);
  assert.equal(rows[0].id, 'node_1');
  assert.equal(rows[3].id, 'row-2');
});

test('warroom graph: edges/chains/targets coerced, layout survives', () => {
  const view = graphView({
    targets: [{ target: 'example.com', findings: '3', worst: 'junk' }, { target: 'example.com' }, { target: {} }, null],
    nodes: [{ id: 'node_1', type: 'asset', label: 'example.com' }, { id: 'node_2', type: 'finding', label: { x: 1 }, severity: 'low' }],
    edges: [{ id: 'edge_1', from: 'node_1', to: 'node_2', relation: 'evil' }, null, { from: {}, to: [] }],
    chains: [{ id: 'chain_1', title: {}, impact: [], severity: 'junk', status: 'junk', steps: 'node_2' },
      { id: 'chain_1', title: 'dup', status: 'proposed', steps: ['node_2', 7, null, 'node_2'] }],
  });
  assert.equal(view.targets.length, 1);
  assert.equal(view.targets[0].findings, 0);
  assert.equal(view.targets[0].worst, null);
  assert.equal(view.edges[0].relation, 'leads_to');
  assert.equal(new Set(view.edges.map((e) => e.key)).size, 3);
  assert.equal(view.chains[0].severity, 'info');
  assert.equal(view.chains[0].status, null); // no lying label, no confirm action
  assert.deepEqual(view.chains[0].steps, []);
  assert.equal(view.chains[1].idUsable, false);
  assert.deepEqual(view.chains[1].steps, ['node_2', 'node_2']);
  const layout = layoutGraph(view.nodes, view.edges);
  assert.equal(layout.nodes.length, 2);
  assert.ok(Number.isFinite(layout.width) && Number.isFinite(layout.height));
});

test('warroom folds: remove/merge over junk cached payload never throw', () => {
  for (const junk of [null, 42, 'x', { nodes: 'x', edges: {}, chains: [{ steps: null }, null] }]) {
    assert.ok(leavesOk(removeNodeFromGraph(junk, 'node_1')));
    assert.ok(leavesOk(mergeChain(junk, { id: 'chain_1', status: 'confirmed' })));
    assert.ok(leavesOk(mergeChain(junk, null)));
  }
  const current = {
    nodes: [{ id: 'node_1' }, { id: 'node_2' }],
    edges: [{ id: 'edge_1', from: 'node_1', to: 'node_2' }],
    chains: [{ id: 'chain_1', steps: ['node_2'] }, { id: 'chain_2', steps: ['node_1', 'node_2'] }],
  };
  const after = removeNodeFromGraph(current, 'node_1');
  assert.deepEqual(after.nodes.map((n) => n.id), ['node_2']);
  assert.deepEqual(after.edges, []);
  assert.deepEqual(after.chains.map((c) => c.id), ['chain_1']);
  const merged = mergeChain(current, { id: 'chain_1', status: 'confirmed' });
  assert.equal(merged.chains[0].status, 'confirmed');
  assert.deepEqual(merged.chains[0].steps, ['node_2']);
});

test('warroom timeline/hunts: junk steps and chat rows coerced', () => {
  assert.deepEqual(timelineRows(null), []);
  assert.deepEqual(timelineRows('x'), []);
  const rows = timelineRows([{ kind: 'thinking', label: { x: 1 }, at: 'junk' }, null,
    { kind: 'done', label: 'Finished', at: '2026-12-19T10:00:00Z' }]);
  assert.deepEqual(rows.map((r) => r.kind), ['step', 'step', 'done']);
  assert.equal(rows[0].label, '');
  assert.equal(rows[0].at, null);
  assert.equal(new Set(rows.map((r) => r.key)).size, 3);

  const hunts = huntOptions(
    [{ chatId: 'chat_2' }, { chatId: '../x' }, null, { chatId: 'chat_2' }],
    [null, { id: 'chat_1', title: 'First' }, { id: 'chat_2', title: { x: 1 } }, { id: '../y', title: 'bad' }],
  );
  assert.deepEqual(hunts, [{ id: 'chat_2', title: '' }, { id: 'chat_1', title: 'First' }]);
  assert.deepEqual(huntOptions(null, null), []);
});

test('warroom authz/findings/cvss: junk cells, summary and score coerced', () => {
  const authz = authzView({
    rows: [{ resourceKey: 'k1', method: {}, host: 'api.example.com', pathTemplate: '/u/{id}',
      ownerActor: 'A', sensitivity: 'high', cells: 'nope' },
    { resourceKey: 'k1', cells: [{ actor: 'unauth', state: 'pwned', stale: 'yes', closed: true }, null] }, null],
    summary: { allowed: '2', denied: -1, leak: {}, suspected: 1.9, unknown: 3 },
  });
  assert.equal(authz.rows.length, 3);
  assert.equal(new Set(authz.rows.map((r) => r.key)).size, 3);
  assert.deepEqual(authz.rows[0].cells, []);
  assert.equal(authz.rows[1].cells[0].state, 'unknown');
  assert.equal(authz.rows[1].cells[0].stale, false);
  assert.equal(authz.rows[1].cells[0].closed, true);
  assert.deepEqual(authz.summary, { allowed: 0, denied: 0, leak: 0, suspected: 1, unknown: 3 });
  assert.deepEqual(authzView(null), { rows: [], summary: null });
  assert.equal(authzView({ summary: 'x' }).summary, null);

  const findings = findingsView({ items: 'x', summary: { confirmed: {}, suspected: 2 } });
  assert.deepEqual(findings.items, []);
  assert.deepEqual(findings.summary, { confirmed: 0, suspected: 2 });
  assert.deepEqual(findingsView(null), { items: [], summary: null });

  assert.equal(cvssResult(null), null);
  assert.equal(cvssResult({ score: '7.5', severity: 'high' }), null);
  assert.deepEqual(cvssResult({ score: 9.8, severity: 'junk', vector: 'CVSS:3.1/AV:N' }),
    { score: 9.8, severity: 'critical', vector: 'CVSS:3.1/AV:N' });
  assert.equal(countOrZero('3'), 0);
  assert.equal(countOrZero(3.7), 3);
});
