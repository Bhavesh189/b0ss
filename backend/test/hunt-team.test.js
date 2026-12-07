/**
 * Hunt-team leads board (builder B).
 * Unit tests for huntBoard.js: post/list/get, update (escalate/assign/
 * drop), pure ranking, and chaining leads into a War Room chain.
 * Mock LLM only, no real AI calls, no real hunts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { signup } = t;
const { postLead, listLeads, getLead, updateLead, rankLeads, chainLeads, LEAD_STATUSES, SEVERITY_GUESSES } = await import(
  '../src/services/huntBoard.js'
);
const { getGraph } = await import('../src/services/warroom.js');

let user;

test('setup: fresh user', async () => {
  user = await signup('Board User');
  assert.ok(user.user.id);
});

test('exports: statuses and severity guesses match the contract', () => {
  assert.deepEqual([...LEAD_STATUSES].sort(), ['assigned', 'chained', 'confirmed', 'dropped', 'escalated', 'open', 'refuted'].sort());
  assert.deepEqual([...SEVERITY_GUESSES].sort(), ['critical', 'high', 'info', 'low', 'medium'].sort());
});

test('postLead inserts and listLeads returns it, newest last', async () => {
  const chatId = 'chat_team_post';
  const first = await postLead(user.user.id, {
    chatId,
    specialist: 'Recon',
    family: 'recon',
    playbookId: 'xss',
    title: 'Reflected input in search',
    hypothesis: 'What if I change the q parameter to inject a script tag?',
    target: 'example.com/search',
    evidence: 'q value echoed unescaped',
    severityGuess: 'high',
  });
  assert.equal(first.status, 'open');
  assert.equal(first.chainId, null);
  assert.equal(first.assignee, null);
  assert.equal(first.reason, null);
  assert.match(first.id, /^lead_/);
  const second = await postLead(user.user.id, {
    chatId,
    specialist: 'parent',
    family: 'parent',
    playbookId: 'unknown-playbook',
    title: 'Open redirect on login',
    hypothesis: 'What if I replace the next parameter with an external URL?',
    target: 'example.com/login',
    evidence: '',
    // severityGuess omitted -> defaults to 'info'
  });
  assert.equal(second.severityGuess, 'info');
  assert.equal(second.playbookId, 'unknown-playbook', 'unknown playbookId is recorded as-is');
  const leads = await listLeads(user.user.id, chatId);
  assert.equal(leads.length, 2);
  assert.equal(leads[0].id, first.id);
  assert.equal(leads[1].id, second.id, 'newest last');
  assert.deepEqual(await listLeads(user.user.id, chatId, { status: 'open' }), leads);
  assert.deepEqual(await listLeads(user.user.id, chatId, { status: 'dropped' }), []);
  assert.deepEqual(await listLeads(user.user.id, 'chat_team_empty'), [], 'no leads yet -> []');
});

test('postLead validation: missing hypothesis throws', async () => {
  await assert.rejects(
    () =>
      postLead(user.user.id, {
        chatId: 'chat_team_validation',
        specialist: 'Recon',
        family: 'recon',
        playbookId: 'xss',
        title: 'No hypothesis here',
        hypothesis: '   ',
        target: 'example.com',
      }),
    (e) => e.code === 'validation' && /hypothesis/i.test(e.message),
  );
  await assert.rejects(
    () =>
      postLead(user.user.id, {
        chatId: 'chat_team_validation',
        specialist: 'Recon',
        family: 'recon',
        playbookId: 'xss',
        title: '',
        hypothesis: 'What if I change this?',
        target: 'example.com',
      }),
    (e) => e.code === 'validation' && /title/i.test(e.message),
  );
});

test('updateLead: escalate, assign, drop with reason; drop without reason throws', async () => {
  const chatId = 'chat_team_update';
  const lead = await postLead(user.user.id, {
    chatId,
    specialist: 'Recon',
    family: 'recon',
    playbookId: 'idor',
    title: 'IDOR on profile id',
    hypothesis: 'What if I change the id to another user?',
    target: 'example.com/profile',
    severityGuess: 'critical',
  });
  const escalated = await updateLead(user.user.id, { chatId, leadId: lead.id, status: 'escalated' });
  assert.equal(escalated.status, 'escalated');
  assert.equal(escalated.title, lead.title);
  const assigned = await updateLead(user.user.id, { chatId, leadId: lead.id, status: 'assigned', assignee: 'Auth' });
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.assignee, 'Auth');
  await assert.rejects(
    () => updateLead(user.user.id, { chatId, leadId: lead.id, status: 'dropped' }),
    (e) => e.code === 'validation' && /reason/i.test(e.message),
  );
  await assert.rejects(
    () => updateLead(user.user.id, { chatId, leadId: lead.id, status: 'dropped', reason: '   ' }),
    (e) => e.code === 'validation',
  );
  const dropped = await updateLead(user.user.id, { chatId, leadId: lead.id, status: 'dropped', reason: 'Not reproducible: id is signed' });
  assert.equal(dropped.status, 'dropped');
  assert.equal(dropped.reason, 'Not reproducible: id is signed');
  await assert.rejects(
    () => updateLead(user.user.id, { chatId, leadId: lead.id, status: 'bogus' }),
    (e) => e.code === 'validation',
  );
  await assert.rejects(
    () => updateLead(user.user.id, { chatId, leadId: 'lead_missing', status: 'open' }),
    (e) => e.code === 'not_found',
  );
});

test('rankLeads: critical+evidence outranks info; dropped sorts last; ties newest first', () => {
  const ranked = rankLeads([
    { id: 'a', severityGuess: 'info', status: 'open', hypothesis: 'look at this page', evidence: '', createdAt: '2026-12-07T10:00:00.000Z' },
    { id: 'b', severityGuess: 'critical', status: 'open', hypothesis: 'What if I inject a payload here?', evidence: 'reflected', createdAt: '2026-12-07T10:01:00.000Z' },
    { id: 'c', severityGuess: 'critical', status: 'dropped', hypothesis: 'What if I inject a payload here?', evidence: 'reflected', createdAt: '2026-12-07T10:02:00.000Z' },
    { id: 'd', severityGuess: 'medium', status: 'escalated', hypothesis: 'What if I bypass the check?', evidence: '', createdAt: '2026-12-07T10:03:00.000Z' },
  ]);
  // b: 40 + 5 + 10 + 5 = 60; d: 20 + 10 + 0 + 5 = 35; a: 0 + 5 = 5; c: 40 - 100 + 10 + 5 = -45
  assert.deepEqual(
    ranked.map((l) => [l.id, l.score]),
    [
      ['b', 60],
      ['d', 35],
      ['a', 5],
      ['c', -45],
    ],
  );
  assert.equal(ranked.at(-1).status, 'dropped', 'dropped sorts last');
  // Ties: same score -> newest first, and the input array is untouched.
  const tied = rankLeads([
    { id: 'old', severityGuess: 'low', status: 'open', hypothesis: 'plain note', evidence: '', createdAt: '2026-12-07T09:00:00.000Z' },
    { id: 'new', severityGuess: 'low', status: 'open', hypothesis: 'plain note', evidence: '', createdAt: '2026-12-07T11:00:00.000Z' },
  ]);
  assert.deepEqual(tied.map((l) => l.id), ['new', 'old']);
  assert.equal(tied[0].score, 15);
  assert.ok('score' in tied[0], 'score field is added');
});

test('chainLeads: 2 leads create a warroom chain and mark leads chained', async () => {
  const chatId = 'chat_team_chain';
  const one = await postLead(user.user.id, {
    chatId,
    specialist: 'Recon',
    family: 'recon',
    playbookId: 'xss',
    title: 'Stored XSS in comment',
    hypothesis: 'What if I inject a script in the comment body?',
    target: 'example.com/comments',
    evidence: 'payload stored and rendered',
    severityGuess: 'high',
  });
  const two = await postLead(user.user.id, {
    chatId,
    specialist: 'Auth',
    family: 'auth',
    playbookId: 'idor',
    title: 'Admin panel reachable',
    hypothesis: 'What if I change the role cookie to admin?',
    target: 'example.com/admin',
    evidence: 'admin page loads',
    severityGuess: 'critical',
  });
  const { chain, nodes, leads } = await chainLeads(user.user.id, {
    chatId,
    leadIds: [one.id, two.id],
    title: 'XSS to admin takeover',
    impact: 'Stored XSS plus admin access gives account takeover.',
    rationale: 'The XSS fires in the admin panel, which the second lead reaches.',
    severity: 'critical',
  });
  assert.ok(chain.id, 'chain has an id');
  assert.equal(chain.steps.length, 2);
  assert.equal(nodes.length, 2);
  assert.ok(nodes.every((n) => n.id), 'every node has an id');
  assert.equal(leads.length, 2);
  assert.ok(leads.every((l) => l.status === 'chained' && l.chainId === chain.id), 'leads marked chained with the chainId');
  const graph = await getGraph(user.user.id);
  const found = graph.chains.find((c) => c.id === chain.id);
  assert.ok(found, 'chain present in the War Room graph');
  assert.equal(found.steps.length, 2);
  assert.deepEqual(found.steps, nodes.map((n) => n.id), 'steps are the node ids in lead order');
  const stored = await listLeads(user.user.id, chatId, { status: 'chained' });
  assert.equal(stored.length, 2);
});

test('chainLeads: 1 lead throws', async () => {
  const chatId = 'chat_team_chain_one';
  const one = await postLead(user.user.id, {
    chatId,
    specialist: 'Recon',
    family: 'recon',
    playbookId: 'xss',
    title: 'Lone lead',
    hypothesis: 'What if I change this?',
    target: 'example.com',
    severityGuess: 'low',
  });
  await assert.rejects(
    () => chainLeads(user.user.id, { chatId, leadIds: [one.id], title: 'Too short', impact: 'x' }),
    (e) => e.code === 'validation',
  );
  await assert.rejects(
    () => chainLeads(user.user.id, { chatId, leadIds: [one.id, 'lead_missing'], title: 'Missing lead', impact: 'x' }),
    (e) => e.code === 'not_found',
  );
});

test('chainLeads: a dropped lead throws', async () => {
  const chatId = 'chat_team_chain_dropped';
  const one = await postLead(user.user.id, {
    chatId,
    specialist: 'Recon',
    family: 'recon',
    playbookId: 'xss',
    title: 'Dead lead',
    hypothesis: 'What if I inject here?',
    target: 'example.com/a',
    severityGuess: 'medium',
  });
  const two = await postLead(user.user.id, {
    chatId,
    specialist: 'Recon',
    family: 'recon',
    playbookId: 'xss',
    title: 'Live lead',
    hypothesis: 'What if I change this header?',
    target: 'example.com/b',
    severityGuess: 'medium',
  });
  await updateLead(user.user.id, { chatId, leadId: one.id, status: 'dropped', reason: 'False positive' });
  await assert.rejects(
    () => chainLeads(user.user.id, { chatId, leadIds: [one.id, two.id], title: 'Has a dead lead', impact: 'x' }),
    (e) => e.code === 'validation',
  );
  assert.equal((await getLead(user.user.id, chatId, two.id)).status, 'open', 'the live lead was not chained');
});

test('getLead returns null for an unknown id', async () => {
  assert.equal(await getLead(user.user.id, 'chat_team_post', 'lead_does_not_exist'), null);
});

test('teardown', async () => {
  await t.teardown();
});
