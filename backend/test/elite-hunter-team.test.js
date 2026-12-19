import test from 'node:test';
import assert from 'node:assert/strict';
import { TEAM_ROLES, HUNT_PHASES, roleById, teamBrief, heartbeatDecision, validateResumeSnapshot, resumeSnapshot } from '../src/services/huntRoles.js';
import { coverageMatrix, coverageHonesty, huntFiles } from '../src/services/huntArchivist.js';
import { spendByRole, orderByValue, leadBudgetDecision, retestPlan } from '../src/services/huntEconomist.js';
import { toolFate, toolAcquisition, reviewToolbox } from '../src/services/huntToolbox.js';
import { proposeChains } from '../src/services/huntChain.js';

test('team roles: full shape, hunter owns data, brief honest', () => {
  const ids = TEAM_ROLES.map((r) => r.id);
  for (const id of ['boss', 'hunter', 'planner', 'manager', 'supervisor', 'scope-guardian', 'archivist', 'chain-builder', 'tool-smith', 'verifier', 'economist', 'retester']) {
    assert.ok(ids.includes(id), id);
  }
  assert.match(roleById('hunter').owns, /all hunt data/);
  assert.equal(roleById('constructor'), null);
  assert.match(teamBrief(), /never submit/);
  assert.deepEqual([...HUNT_PHASES], ['intake', 'understand', 'plan', 'test', 'prove', 'report', 'learn']);
});

test('supervisor heartbeat: down/hung/budget-burning workers removed', () => {
  const now = 1_000_000_000;
  assert.equal(heartbeatDecision({ now, lastBeatAt: now - 1000, progressAt: now - 1000 }).action, 'keep');
  assert.equal(heartbeatDecision({ now, lastBeatAt: now - 999_999 }).action, 'remove');
  assert.equal(heartbeatDecision({ now, lastBeatAt: now, progressAt: now - 999_999 }).action, 'replace');
  assert.equal(heartbeatDecision({ now, lastBeatAt: now, spentTokens: 500, budgetTokens: 500 }).action, 'remove');
  assert.equal(heartbeatDecision({}).action, 'watch');
  assert.equal(heartbeatDecision({ now, lastBeatAt: 'junk' }).action, 'remove');
});

test('crash-resume: junk snapshot fails closed, done work not redone', () => {
  assert.equal(validateResumeSnapshot(null).ok, false);
  assert.equal(validateResumeSnapshot({ phase: 'constructor' }).ok, false);
  const snap = resumeSnapshot({ phase: 'test', done: ['a', 'b'], next: ['b', 'c', 42] });
  const v = validateResumeSnapshot(snap);
  assert.equal(v.ok, true);
  assert.deepEqual(v.done, ['a', 'b']);
  assert.deepEqual(v.next, ['c']);
});

test('archivist coverage matrix: honesty, junk never reads tested', () => {
  const m = coverageMatrix({
    features: ['login', 'checkout'],
    bugClasses: ['idor', 'xss'],
    recorded: ['login::idor', { feature: 'checkout', bugClass: 'xss', state: 'constructor' }, { feature: 'login', bugClass: 'xss', state: 'blocked', reason: 'no test account' }],
  });
  assert.equal(m.total, 4);
  assert.equal(m.counts.tested, 1);
  assert.equal(m.counts.blocked, 1);
  assert.equal(m.complete, false);
  assert.match(coverageHonesty(m), /Not fully tested/);
  assert.match(coverageHonesty(null), /nothing recorded/);
  const full = coverageMatrix({ features: ['a'], bugClasses: ['x'], recorded: ['a::x'] });
  assert.equal(full.complete, true);
});

test('archivist hunt files render from recorded state only', () => {
  const files = huntFiles({
    pages: [{ url: 'https://example.com/', title: 'Home' }],
    features: ['login'],
    endpoints: [{ method: 'POST', url: 'https://example.com/login' }],
    coverage: { features: ['login'], bugClasses: ['idor'], recorded: [] },
    leads: [{ status: 'open', title: 'odd param' }],
    deadEnds: [{ what: 'headers', why: 'all set' }],
    decisions: [], lessons: ['check mobile api'],
  });
  assert.match(files['site-map.md'], /example\.com/);
  assert.match(files['coverage-matrix.md'], /untested/);
  assert.match(files['leads.md'], /odd param/);
  assert.match(files['decisions.md'], /Nothing recorded/);
  assert.match(files['lessons.md'], /mobile api/);
  assert.ok(huntFiles(null)['features.md']);
  assert.ok(huntFiles('junk')['leads.md']);
});

test('economist: spend aggregation, value ordering, lead kill', () => {
  const s = spendByRole([
    { role: 'explorer', leadId: 'l1', tokens: 100 },
    { role: 'explorer', tokens: 50 },
    { role: 'constructor', tokens: -5 },
    'junk', { role: 'planner', tokens: 'x' },
  ]);
  assert.equal(s.byRole.explorer, 150);
  assert.equal(s.byLead.l1, 100);
  assert.equal(s.total, 150);
  const ordered = orderByValue([
    { id: 'junk', value: 'x', estTokens: 1 },
    { id: 'good', value: 90, estTokens: 1000 },
    { id: 'cheap', value: 50, estTokens: 100 },
  ]);
  assert.equal(ordered[0].id, 'cheap');
  assert.equal(ordered.at(-1).id, 'junk');
  assert.equal(leadBudgetDecision({ spentTokens: 99999, value: 10, huntBudgetTokens: 100000 }).action, 'kill');
  assert.equal(leadBudgetDecision({ spentTokens: 99999, value: 10, huntBudgetTokens: 100000, progressed: true }).action, 'continue');
  assert.equal(leadBudgetDecision({ spentTokens: 'junk', value: 0 }).action, 'kill');
});

test('retester: old findings first by severity, open leads after', () => {
  const plan = retestPlan({
    previousFindings: [
      { id: 'f1', severity: 'low', title: 'a' },
      { id: 'f2', severity: 'critical', title: 'b' },
      { id: 'f3', severity: 'constructor', title: 'c' },
    ],
    previousLeads: [
      { id: 'l1', status: 'open', title: 'x' },
      { id: 'l2', status: 'dropped', title: 'y' },
    ],
  });
  assert.deepEqual(plan.map((p) => p.id), ['f2', 'f1', 'f3', 'l1']);
});

test('tool-smith: keep proven, remove misbehaving/idle, build only concrete', () => {
  const now = Date.now();
  assert.equal(toolFate({ name: 'a', uses: 3, usefulResults: 2 }).action, 'keep');
  assert.equal(toolFate({ name: 'b', failures: 3, usefulResults: 0 }).action, 'remove');
  assert.equal(toolFate({ name: 'c', uses: 9, usefulResults: 0 }).action, 'remove');
  assert.equal(toolFate({ name: 'd', lastUsedAt: now - 999 * 86400000 }).action, 'remove');
  assert.equal(toolFate(null).action, 'remove');
  assert.equal(toolFate({ name: 'e' }).action, 'watch');
  assert.equal(toolAcquisition({ need: 'x' }).action, 'none');
  assert.equal(toolAcquisition({ need: 'parse graphql schema diffs', existingToolFits: true }).action, 'use-existing');
  assert.equal(toolAcquisition({ need: 'parse graphql schema diffs', allowlistedDownload: true }).action, 'download');
  assert.equal(toolAcquisition({ need: 'parse graphql schema diffs' }).action, 'build');
  const review = reviewToolbox([{ name: 'a', usefulResults: 1 }, { name: 'b', failures: 5 }]);
  assert.equal(review.keep.length, 1);
  assert.equal(review.remove.length, 1);
});

test('chain builder: shared-surface leads proposed, dead leads ignored', () => {
  const proposals = proposeChains([
    { id: '1', status: 'open', target: 'https://a.example.com/x' },
    { id: '2', status: 'confirmed', target: 'https://a.example.com/y' },
    { id: '3', status: 'dropped', target: 'https://a.example.com/z' },
    { id: '4', status: 'open', target: 'https://b.example.com/' },
    'junk', null,
  ]);
  assert.equal(proposals.length, 1);
  assert.deepEqual(proposals[0].leadIds, ['1', '2']);
  assert.match(proposals[0].rationale, /not proven/);
});
