/**
 * Feature round 0745 item 1: the agent tool `add_graph_node` passes
 * `cvssVector` through to finding nodes, so the agent can score what it
 * finds. The service (warroom.js), findings API and UI already accepted it;
 * only the tool schema was missing. Mock LLM; no real AI or platform calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, teardown } = t;
const { buildTools, runTool } = await import('../src/services/tools.js');

test.after(async () => { await teardown(); });

let alice;
let chatId;

async function callTool(userId, name, args, job = null, chat = chatId) {
  const ctx = { userId, chatId: chat, job };
  const tools = buildTools(ctx);
  return runTool(ctx, tools, { id: `call_${name}`, name, arguments: JSON.stringify(args) });
}

test('setup account + chat', async () => {
  alice = await signup('Alice CVSS Tool');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'hunt example.com' });
  chatId = chat.body.id;
});

test('tool schema exposes cvssVector on add_graph_node', async () => {
  const tools = buildTools({ userId: alice.user.id, chatId, job: null });
  const tool = tools.find((x) => x.name === 'add_graph_node');
  assert.ok(tool, 'add_graph_node exists');
  assert.equal(tool.parameters.properties.cvssVector?.type, 'string');
  assert.match(tool.parameters.properties.cvssVector.description, /CVSS:3\.1/);
});

test('finding via the tool stores the vector, score and severity', async () => {
  const vector = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H';
  const res = await callTool(alice.user.id, 'add_graph_node', {
    type: 'finding', label: 'RCE via unsanitised upload', severity: 'critical',
    evidence: 'uploaded shell, executed id', cvssVector: vector,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.created, true);
  assert.equal(res.node.cvssVector, vector);
  assert.equal(res.node.cvssScore, 9.8);
  assert.equal(res.node.cvssSeverity, 'critical');

  // The findings API sees the same stored fields.
  const list = await request.get('/v1/findings').set(auth(alice.token));
  assert.equal(list.status, 200);
  const found = list.body.items.find((f) => f.label === 'RCE via unsanitised upload');
  assert.ok(found, JSON.stringify(list.body.items));
  assert.equal(found.cvssScore, 9.8);
  assert.equal(found.cvssVector, vector);
});

test('re-adding the finding with a new vector patches the score', async () => {
  const vector = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:L/A:N';
  const res = await callTool(alice.user.id, 'add_graph_node', {
    type: 'finding', label: 'rce via unsanitised upload', severity: 'high', cvssVector: vector,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.created, false, 'same finding is updated, not duplicated');
  assert.equal(res.node.cvssVector, vector);
  assert.equal(res.node.cvssScore, 6.5);
  assert.equal(res.node.cvssSeverity, 'medium');
});

test('invalid vector fails the tool call and stores nothing', async () => {
  const res = await callTool(alice.user.id, 'add_graph_node', {
    type: 'finding', label: 'Broken vector finding', severity: 'low', cvssVector: 'not-a-vector',
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /CVSS/i);
  const list = await request.get('/v1/findings').set(auth(alice.token));
  assert.equal(list.body.items.some((f) => f.label === 'Broken vector finding'), false);
});

test('non-finding nodes ignore cvssVector', async () => {
  const res = await callTool(alice.user.id, 'add_graph_node', {
    type: 'asset', label: 'api.example.com', cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.node.cvssVector, null);
  assert.equal(res.node.cvssScore, null);
});
