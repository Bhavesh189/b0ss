/**
 * Non-stop cycle — War Room target/chain dates must read junk-safe.
 * Paged lists got epoch-sentinel cursor keys (cursorDateKey/isoOrNull),
 * but getGraph still aggregated and sorted target summaries and chains
 * on the raw stored date, pickTarget picked the "latest target of this
 * hunt" by raw compare, and chain/edge rows reached the client as
 * stored. A legacy/imported/torn row with an object or string-junk date
 * ("zzzz" > "2026-…") pinned its target/chain on top forever, a junk-
 * dated node hijacked new nodes into the wrong recon map, and the junk
 * date itself was exposed unchanged. Junk dates now sort last (a real
 * createdAt still counts when updatedAt is junk) and read null; valid
 * rows keep exact shapes and order.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-warroom-junk-dates-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));
const { getGraph, addNode, setChainStatus, linkNodes } = await import('../src/services/warroom.js');

const USER = '0123456789abcdef01234567';
const NEW = '2026-12-19T00:00:00.000Z';
const MID = '2026-12-18T00:00:00.000Z';
const OLD = '2026-12-17T00:00:00.000Z';

async function seed(name, items) {
  const file = getStore().userPath(USER, `${name}.json`);
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({ items }));
}

const node = (id, target, dates) => ({
  id, type: 'asset', label: `${id}.example.com`, target, severity: null,
  status: null, evidence: '', fileIds: [], chatId: 'chat_1', createdBy: null, ...dates,
});

test('getGraph targets: junk dates sort last and read null, real createdAt still counts', async () => {
  await seed('warroom/nodes', [
    node('node_junk', 'junk.example', { createdAt: { x: 1 }, updatedAt: 'zzzz' }),
    node('node_old', 'old.example', { createdAt: OLD, updatedAt: OLD }),
    node('node_fb', 'fallback.example', { createdAt: NEW, updatedAt: ['junk'] }),
    node('node_mid', 'mid.example', { createdAt: OLD, updatedAt: MID }),
    // A junk-dated node must not raise its target above the target's real date.
    node('node_mid_junk', 'mid.example', { createdAt: 'not-a-date', updatedAt: { evil: true } }),
  ]);
  await seed('warroom/edges', []);
  await seed('warroom/chains', []);
  const g = await getGraph(USER);
  assert.deepEqual(g.targets.map((t) => t.target),
    ['fallback.example', 'mid.example', 'old.example', 'junk.example']);
  assert.equal(g.targets[0].updatedAt, NEW);
  assert.equal(g.targets[1].updatedAt, MID);
  assert.equal(g.targets[3].updatedAt, null);
});

test('getGraph chains/edges: junk createdAt sorts last and reads null, valid shape kept', async () => {
  await seed('warroom/nodes', [
    node('node_a', 'example.com', { createdAt: OLD, updatedAt: OLD }),
    node('node_b', 'example.com', { createdAt: OLD, updatedAt: OLD }),
  ]);
  await seed('warroom/edges', [
    { id: 'edge_junk', from: 'node_a', to: 'node_b', relation: 'hosts', note: '', createdAt: { x: 1 } },
    { id: 'edge_ok', from: 'node_b', to: 'node_a', relation: 'hosts', note: 'n', createdAt: OLD },
  ]);
  const chain = (id, createdAt) => ({
    id, title: id, steps: ['node_a', 'node_b'], impact: 'i', rationale: '',
    severity: 'high', status: 'proposed', chatId: 'chat_1', createdBy: null, createdAt,
  });
  await seed('warroom/chains', [
    chain('chain_junk', 'zzzz'),
    chain('chain_old', OLD),
    chain('chain_new', NEW),
    chain('chain_obj', { x: 1 }),
  ]);
  const g = await getGraph(USER);
  assert.deepEqual(g.chains.slice(0, 2).map((c) => c.id), ['chain_new', 'chain_old']);
  assert.deepEqual(new Set(g.chains.slice(2).map((c) => c.id)), new Set(['chain_junk', 'chain_obj']));
  assert.equal(g.chains.find((c) => c.id === 'chain_junk').createdAt, null);
  assert.equal(g.chains.find((c) => c.id === 'chain_obj').createdAt, null);
  assert.deepEqual(g.chains.find((c) => c.id === 'chain_new'), chain('chain_new', NEW));
  assert.equal(g.edges.find((e) => e.id === 'edge_junk').createdAt, null);
  assert.equal(g.edges.find((e) => e.id === 'edge_ok').createdAt, OLD);
});

test('pickTarget: junk-dated node cannot hijack the hunt target for a new node', async () => {
  await seed('warroom/nodes', [
    { ...node('node_junk', 'junk.example', { createdAt: 'zzzz', updatedAt: { x: 1 } }), type: 'finding', label: 'junk finding' },
    { ...node('node_real', 'real.example', { createdAt: OLD, updatedAt: MID }), type: 'finding', label: 'real finding' },
  ]);
  await seed('warroom/edges', []);
  await seed('warroom/chains', []);
  // A tech node with a non-host label falls back to the hunt's latest target.
  const { node: added } = await addNode(USER, { type: 'tech', label: 'nginx' }, { chatId: 'chat_1' });
  assert.equal(added.target, 'real.example');
});

test('setChainStatus/linkNodes dup: junk stored createdAt reads null, not raw', async () => {
  await seed('warroom/nodes', [
    node('node_a', 'example.com', { createdAt: OLD, updatedAt: OLD }),
    node('node_b', 'example.com', { createdAt: OLD, updatedAt: OLD }),
  ]);
  await seed('warroom/edges', [
    { id: 'edge_dup', from: 'node_a', to: 'node_b', relation: 'hosts', note: '', createdAt: 'zzzz' },
  ]);
  await seed('warroom/chains', [
    { id: 'chain_1', title: 't', steps: ['node_a', 'node_b'], impact: '', rationale: '', severity: 'low', status: 'proposed', chatId: null, createdBy: null, createdAt: [1] },
  ]);
  const c = await setChainStatus(USER, 'chain_1', 'confirmed');
  assert.equal(c.status, 'confirmed');
  assert.equal(c.createdAt, null);
  const e = await linkNodes(USER, { from: 'node_a', to: 'node_b', relation: 'hosts' });
  assert.equal(e.id, 'edge_dup');
  assert.equal(e.createdAt, null);
});

test('junk-date fuzz: no junk target/chain date ever outranks a real one', async () => {
  const junks = [{}, [], 0, 9999999999999, true, null, '', 'zzzz', '9999-99-99', '2026-13-45T99:99:99Z', '[object Object]'];
  // Deterministic pseudo-random mix, ~3000 trials over junk/real placement.
  let s = 123456789;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  for (let trial = 0; trial < 3000; trial += 1) {
    const junk = junks[Math.floor(rnd() * junks.length)];
    const nodes = [
      node('node_real', 'real.example', { createdAt: OLD, updatedAt: OLD }),
      node('node_junk', 'junk.example', { createdAt: junk, updatedAt: junk }),
    ];
    if (rnd() < 0.5) nodes.reverse();
    await seed('warroom/nodes', nodes);
    await seed('warroom/edges', []);
    await seed('warroom/chains', [
      { id: 'chain_real', title: 'r', steps: ['node_real', 'node_junk'], impact: '', rationale: '', severity: 'low', status: 'proposed', chatId: null, createdBy: null, createdAt: OLD },
      { id: 'chain_junk', title: 'j', steps: ['node_real', 'node_junk'], impact: '', rationale: '', severity: 'low', status: 'proposed', chatId: null, createdBy: null, createdAt: junk },
    ]);
    const g = await getGraph(USER);
    assert.equal(g.targets[0].target, 'real.example', `trial ${trial} junk=${JSON.stringify(junk)}`);
    assert.equal(g.targets[1].updatedAt, null, `trial ${trial}`);
    assert.equal(g.chains[0].id, 'chain_real', `trial ${trial} junk=${JSON.stringify(junk)}`);
    assert.equal(g.chains[1].createdAt, null, `trial ${trial}`);
  }
});
