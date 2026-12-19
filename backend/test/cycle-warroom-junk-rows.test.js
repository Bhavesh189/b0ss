/**
 * Non-stop cycle — War Room rows must read junk-safe beyond dates.
 * Junk dates were fixed last cycle, but the rest of a legacy/imported/
 * torn row still reached callers raw: a chain whose steps is not an
 * array threw in getGraph/deleteNode (the whole War Room 500s), an
 * object label/target/severity/status/evidence/fileIds/chatId/
 * createdBy/cvss field reached the client as stored, a junk severity
 * pinned itself as a target's "worst", a target named "__proto__"
 * vanished from the summary, addNode threw spreading a junk existing
 * fileIds (and its label compare threw on a non-string label), and
 * huntTimeline threw on a torn event row. Rows now coerce at the
 * mapper (caps match the write limits); valid rows keep exact shapes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-warroom-junk-rows-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));
const { getGraph, addNode, deleteNode, setChainStatus, linkNodes, combinedSeverity, toNode, huntTimeline } =
  await import('../src/services/warroom.js');

const USER = '0123456789abcdef01234567';
const OLD = '2026-12-17T00:00:00.000Z';

async function seed(name, items) {
  const file = getStore().userPath(USER, `${name}.json`);
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({ items }));
}

const validNode = {
  id: 'node_a', type: 'finding', label: 'SQLi in login', target: 'example.com',
  severity: 'high', status: 'confirmed', evidence: 'OR 1=1', fileIds: ['file_abc'],
  chatId: 'chat_1', createdBy: { kind: 'agent', label: 'B0SS', jobId: 'job_1' },
  cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', cvssScore: 9.8,
  cvssSeverity: 'critical', createdAt: OLD, updatedAt: OLD,
};
const validChain = {
  id: 'chain_ok', title: 'Redirect + token leak', steps: ['node_a', 'node_b'],
  impact: 'ATO', rationale: 'why', severity: 'critical', status: 'proposed',
  chatId: 'chat_1', createdBy: 'hunt-team', createdAt: OLD,
};
const validEdge = { id: 'edge_ok', from: 'node_a', to: 'node_b', relation: 'hosts', note: 'n', createdAt: OLD };

test('getGraph: junk node/chain/edge fields coerce, junk steps never throw, valid shapes exact', async () => {
  await seed('warroom/nodes', [
    validNode,
    { id: 'node_b', type: 'asset', label: 'api.example.com', target: 'example.com', severity: null, status: null, evidence: '', fileIds: [], chatId: null, createdBy: null, createdAt: OLD, updatedAt: OLD },
    {
      id: 'node_junk', type: { x: 1 }, label: { evil: true }, target: ['x'], severity: 'pwned',
      status: { s: 1 }, evidence: 42, fileIds: 'file_abc', chatId: { c: 1 },
      createdBy: { kind: 'root', label: { l: 1 } }, cvssVector: {}, cvssScore: 'high',
      cvssSeverity: 'pwned', createdAt: OLD, updatedAt: OLD,
    },
    {
      id: 'node_junk_finding', type: 'finding', label: 'x'.repeat(5000), target: '__proto__',
      severity: { sev: 1 }, status: 'y'.repeat(100), evidence: 'e'.repeat(9000),
      fileIds: ['file_ok', { toString: () => 'file_fake' }, 'not-a-file', 7, 'file_ok'],
      chatId: 'chat_1', createdBy: 'hunt-team', cvssScore: 99, createdAt: OLD, updatedAt: OLD,
    },
  ]);
  await seed('warroom/edges', [
    validEdge,
    { id: 'edge_junk', from: 'node_a', to: 'node_b', relation: { r: 1 }, note: { n: 1 }, createdAt: OLD },
    { id: 'edge_ghost', from: { f: 1 }, to: 'node_b', relation: 'hosts', note: '', createdAt: OLD },
  ]);
  await seed('warroom/chains', [
    validChain,
    { id: 'chain_str_steps', title: 't', steps: 'node_a', impact: '', rationale: '', severity: 'low', status: 'proposed', chatId: null, createdBy: null, createdAt: OLD },
    { id: 'chain_null_steps', title: { t: 1 }, steps: null, impact: {}, rationale: [], severity: 'pwned', status: 'maybe', chatId: {}, createdBy: 42, createdAt: OLD },
    { id: 'chain_mixed', title: 'm', steps: ['node_a', { s: 1 }, 7, 'node_b'], impact: 'i', rationale: '', severity: 'medium', status: 'confirmed', chatId: null, createdBy: null, createdAt: OLD },
  ]);
  const g = await getGraph(USER);
  // Valid rows keep exact shapes.
  assert.deepEqual(g.nodes.find((n) => n.id === 'node_a'), validNode);
  assert.deepEqual(g.chains.find((c) => c.id === 'chain_ok'), validChain);
  assert.deepEqual(g.edges.find((e) => e.id === 'edge_ok'), validEdge);
  // Junk node coerces to safe defaults, nothing object-shaped leaks.
  const junk = g.nodes.find((n) => n.id === 'node_junk');
  assert.deepEqual(junk, {
    id: 'node_junk', type: 'asset', label: '', target: 'unsorted', severity: null,
    status: null, evidence: '', fileIds: [], chatId: null, createdBy: null,
    cvssVector: null, cvssScore: null, cvssSeverity: null, createdAt: OLD, updatedAt: OLD,
  });
  const jf = g.nodes.find((n) => n.id === 'node_junk_finding');
  assert.equal(jf.label.length, 300);
  assert.equal(jf.severity, 'info'); // junk severity reads as the backend floor, never "pwned"
  assert.equal(jf.status.length, 20);
  assert.equal(jf.evidence.length, 4000);
  assert.deepEqual(jf.fileIds, ['file_ok']); // only real file ids, deduped
  assert.equal(jf.cvssScore, null); // out of 0-10 range
  // Target summaries: junk severity never becomes "worst", __proto__ target survives.
  const proto = g.targets.find((t) => t.target === '__proto__');
  assert.ok(proto, '__proto__ target present in summary');
  assert.equal(proto.worst, 'info');
  assert.equal(proto.findings, 1);
  assert.equal(g.targets.find((t) => t.target === 'example.com').worst, 'high');
  assert.equal(g.targets.find((t) => t.target === 'unsorted').assets, 1);
  // Junk-steps chains are excluded, never throw; mixed steps keep real ids only.
  assert.deepEqual(g.chains.map((c) => c.id).sort(), ['chain_mixed', 'chain_ok']);
  assert.deepEqual(g.chains.find((c) => c.id === 'chain_mixed').steps, ['node_a', 'node_b']);
  // Junk edge coerces; ghost-from edge is filtered out.
  const je = g.edges.find((e) => e.id === 'edge_junk');
  assert.equal(je.relation, 'leads_to');
  assert.equal(je.note, '');
  assert.ok(!g.edges.some((e) => e.id === 'edge_ghost'));
  // Target filter uses the coerced target.
  const filtered = await getGraph(USER, { target: 'unsorted' });
  assert.deepEqual(filtered.nodes.map((n) => n.id), ['node_junk']);
});

test('deleteNode/setChainStatus/linkNodes dup survive junk-steps chains and junk fields', async () => {
  await seed('warroom/nodes', [
    { ...validNode },
    { id: 'node_b', type: 'asset', label: 'api.example.com', target: 'example.com', severity: null, status: null, evidence: '', fileIds: [], chatId: null, createdBy: null, createdAt: OLD, updatedAt: OLD },
  ]);
  await seed('warroom/edges', [
    { id: 'edge_dup', from: 'node_a', to: 'node_b', relation: 'bogus', note: { n: 1 }, createdAt: OLD },
  ]);
  await seed('warroom/chains', [
    { id: 'chain_junk', title: { t: 1 }, steps: 'node_a', impact: {}, rationale: null, severity: 'pwned', status: 'proposed', chatId: {}, createdBy: [], createdAt: OLD },
    { ...validChain },
  ]);
  const c = await setChainStatus(USER, 'chain_junk', 'confirmed');
  assert.equal(c.status, 'confirmed');
  assert.equal(c.title, '');
  assert.deepEqual(c.steps, []);
  assert.equal(c.severity, 'info');
  assert.equal(c.chatId, null);
  assert.equal(c.createdBy, null);
  const e = await linkNodes(USER, { from: 'node_a', to: 'node_b', relation: 'leads_to' });
  // Stored relation 'bogus' is not the requested one, so this is a fresh
  // edge; either way nothing junk-shaped comes back.
  assert.equal(typeof e.relation, 'string');
  assert.equal(typeof e.note, 'string');
  await deleteNode(USER, 'node_a'); // junk-steps chain must not throw here
  const g = await getGraph(USER);
  assert.ok(!g.nodes.some((n) => n.id === 'node_a'));
  assert.ok(!g.chains.some((ch) => ch.id === 'chain_ok')); // referenced node_a, removed
});

test('addNode: junk existing label/fileIds cannot throw or leak; object input reads empty', async () => {
  await seed('warroom/nodes', [
    { id: 'node_bad_label', type: 'asset', label: 42, target: 'example.com', createdAt: OLD, updatedAt: OLD },
    { id: 'node_existing', type: 'finding', label: 'SQLi in login', target: 'example.com', severity: 'high', status: 'suspected', evidence: '', fileIds: { not: 'array' }, chatId: null, createdBy: null, createdAt: OLD, updatedAt: OLD },
  ]);
  await seed('warroom/edges', []);
  await seed('warroom/chains', []);
  const { node, created } = await addNode(USER, {
    type: 'finding', label: 'sqli in login', target: 'example.com', severity: 'critical',
    evidence: { e: 1 }, fileIds: ['file_new', { toString: () => 'file_fake' }],
  });
  assert.equal(created, false);
  assert.deepEqual(node.fileIds, ['file_new']);
  assert.equal(node.evidence, ''); // object evidence never stored as "[object Object]"
  await assert.rejects(
    addNode(USER, { type: 'asset', label: { evil: true } }),
    (err) => err.code === 'validation' || /label/.test(err.message),
  );
});

test('combinedSeverity/toNode: junk steps and claimed severity never throw or invent', () => {
  assert.equal(combinedSeverity(null, 'pwned'), 'info');
  assert.equal(combinedSeverity([null, { severity: 'high' }, { severity: {} }], null), 'high');
  assert.equal(combinedSeverity([{ severity: 'low' }], 'critical'), 'critical');
  assert.equal(combinedSeverity('nope', '__proto__'), 'info');
  assert.equal(toNode(validNode).severity, 'high');
  assert.equal(toNode({ ...validNode, severity: undefined }).severity, 'info');
});

test('junk fuzz: getGraph never throws and never leaks object-shaped fields', async () => {
  const junks = [{}, [], 0, 42, true, null, '', 'x'.repeat(6000), { toString: () => 'file_fake' }, ['node_a']];
  let s = 987654321;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const pick = () => junks[Math.floor(rnd() * junks.length)];
  for (let trial = 0; trial < 300; trial += 1) {
    await seed('warroom/nodes', [
      { id: 'node_a', type: pick(), label: pick(), target: pick(), severity: pick(), status: pick(), evidence: pick(), fileIds: pick(), chatId: pick(), createdBy: pick(), cvssVector: pick(), cvssScore: pick(), cvssSeverity: pick(), createdAt: OLD, updatedAt: OLD },
      { id: 'node_b', type: 'asset', label: 'b.example.com', target: 'example.com', createdAt: OLD, updatedAt: OLD },
    ]);
    await seed('warroom/edges', [{ id: 'edge_1', from: pick(), to: pick(), relation: pick(), note: pick(), createdAt: OLD }]);
    await seed('warroom/chains', [{ id: 'chain_1', title: pick(), steps: pick(), impact: pick(), rationale: pick(), severity: pick(), status: pick(), chatId: pick(), createdBy: pick(), createdAt: OLD }]);
    const g = await getGraph(USER);
    for (const n of g.nodes) {
      for (const k of ['type', 'label', 'target', 'evidence']) assert.equal(typeof n[k], 'string', `trial ${trial} node.${k}`);
      assert.ok(Array.isArray(n.fileIds) && n.fileIds.every((f) => /^file_[A-Za-z0-9_-]+$/.test(f)), `trial ${trial} fileIds`);
      assert.ok(n.severity === null || ['critical', 'high', 'medium', 'low', 'info'].includes(n.severity), `trial ${trial} severity`);
    }
    for (const t of g.targets) {
      assert.equal(typeof t.target, 'string', `trial ${trial} target`);
      assert.ok(t.worst === null || ['critical', 'high', 'medium', 'low', 'info'].includes(t.worst), `trial ${trial} worst`);
    }
    for (const c of g.chains) {
      assert.ok(Array.isArray(c.steps) && c.steps.every((x) => typeof x === 'string'), `trial ${trial} steps`);
      assert.equal(typeof c.title, 'string', `trial ${trial} chain title`);
    }
    for (const e of g.edges) assert.equal(typeof e.relation, 'string', `trial ${trial} relation`);
  }
});

test('huntTimeline: torn/junk event rows never throw or leak object fields', async () => {
  const file = getStore().userPath(USER, 'hunts/chat_1/events.jsonl');
  await getStore().ensureDir(path.dirname(file));
  const lines = [
    'null',
    '42',
    '"torn"',
    JSON.stringify({ seq: 1, type: 'user_message', at: { x: 1 }, data: { message: { meta: { source: { s: 1 } } } } }),
    JSON.stringify({ seq: 2, type: 'status', at: OLD, data: { label: { l: 1 }, state: 'working' } }),
    JSON.stringify({ seq: 3, type: 'status', at: OLD, data: { label: 'Scanning', state: { s: 1 } } }),
    JSON.stringify({ seq: 4, type: 'status', at: 'zzzz', data: { label: 'x'.repeat(5000), state: 'working' } }),
    JSON.stringify({ seq: 5, type: 'done', at: OLD }),
  ];
  await fsp.writeFile(file, `${lines.join('\n')}\n`);
  const tl = await huntTimeline(USER, 'chat_1', { max: 'junk' });
  assert.deepEqual(tl[0], { at: null, kind: 'start', label: 'Hunt started' });
  assert.deepEqual(tl[1], { at: OLD, kind: 'step', label: 'Scanning' });
  assert.equal(tl[2].at, null);
  assert.equal(tl[2].label.length, 300);
  assert.deepEqual(tl[3], { at: OLD, kind: 'done', label: 'Finished' });
  assert.equal(tl.length, 4);
});
