/** Logic cap overflow: money flows/cases beyond caps are recorded and
 * block completion (never silently dropped); accounted workflows
 * archive so overflow rotates in. */
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV = 'test';
const { deriveLogicFromBrowseIn, logicCompletionBlockers, logicSummary, LOGIC_CAPS } =
  await import('../src/services/huntLogic.js');

function graphWithFlows(n) {
  const flows = Array.from({ length: n }, (_, i) => ({
    id: `f${i}`, kind: 'checkout', provenance: 'tool',
    pattern: `shop${i}.example.com/checkout`,
  }));
  return { browseFirst: { hosts: { h: { flows } } }, logic: null };
}
const REASON = 'no test credentials available for this flow after documented attempts';

test('workflows beyond cap are overflow-accounted and block completion', () => {
  const graph = graphWithFlows(LOGIC_CAPS.workflows + 5);
  const out = deriveLogicFromBrowseIn(graph);
  assert.equal(out.created, LOGIC_CAPS.workflows);
  assert.equal(graph.logic.overflowWorkflowTotal, 5);
  assert.equal(graph.logic.overflowWorkflows.length, 5);
  const blockers = logicCompletionBlockers(graph);
  assert.equal(blockers.overflowWorkflows, 5);
  assert.equal(blockers.blocks, true);
  assert.equal(logicSummary(graph).overflowWorkflows, 5);
  // Idempotent: re-derive does not double-count overflow.
  deriveLogicFromBrowseIn(graph);
  assert.equal(graph.logic.overflowWorkflowTotal, 5);
});

test('accounted workflows archive and overflow rotates in', () => {
  const graph = graphWithFlows(LOGIC_CAPS.workflows + 2);
  deriveLogicFromBrowseIn(graph);
  // Account every case of the first two workflows.
  const wfIds = Object.keys(graph.logic.workflows).slice(0, 2);
  for (const c of Object.values(graph.logic.cases)) {
    if (wfIds.includes(c.workflowId)) {
      c.status = 'closed'; c.closeBasis = 'no-test-creds'; c.closeReason = REASON;
    }
  }
  const out = deriveLogicFromBrowseIn(graph);
  assert.equal(out.created, 2, 'both overflow flows rotated in');
  assert.equal(graph.logic.overflowWorkflowTotal, 0);
  assert.equal(Object.keys(graph.logic.workflows).length, LOGIC_CAPS.workflows);
  for (const id of wfIds) assert.ok(graph.logic.archivedWorkflowIds.includes(id));
  // Archived accounted workflows are not resurrected by re-derive.
  assert.equal(deriveLogicFromBrowseIn(graph).created, 0);
  assert.equal(graph.logic.overflowWorkflowTotal, 0);
});

test('cases beyond total cap are overflow-accounted, not dropped', () => {
  const graph = graphWithFlows(2);
  deriveLogicFromBrowseIn(graph);
  const logic = graph.logic;
  // Fill case cap with accounted filler cases on first workflow.
  const wfId = Object.keys(logic.workflows)[0];
  let i = 0;
  while (Object.keys(logic.cases).length < LOGIC_CAPS.casesTotal) {
    logic.cases[`filler-${i}`] = {
      id: `filler-${i}`, workflowId: wfId, kind: 'replay', risk: 'high',
      status: 'closed', closeBasis: 'no-test-creds', closeReason: REASON,
    };
    i += 1;
  }
  // New flow arrives: its cases must archive accounted fillers, not drop.
  graph.browseFirst.hosts.h.flows.push({
    id: 'fx', kind: 'payment', provenance: 'tool', pattern: 'pay.example.com/pay',
  });
  deriveLogicFromBrowseIn(graph);
  const payWf = Object.values(logic.workflows).find((w) => w.host === 'pay.example.com');
  assert.ok(payWf, 'new workflow created');
  assert.ok(Object.values(logic.cases).some((c) => c.workflowId === payWf.id),
    'its abuse cases admitted by archiving accounted cases');
  assert.equal(logic.overflowCaseTotal, 0);
});

test('load-time over-cap workflows are overflow-recorded idempotently', async () => {
  const { ensureLogicState } = await import('../src/services/huntLogic.js');
  const workflows = {};
  for (let i = 0; i < LOGIC_CAPS.workflows + 3; i += 1) {
    workflows[`wf-${i}`] = { id: `wf-${i}`, host: `h${i}.example.com`, kind: 'checkout', pattern: `h${i}.example.com/checkout` };
  }
  const state = ensureLogicState({ version: 1, workflows, cases: {} });
  assert.equal(Object.keys(state.workflows).length, LOGIC_CAPS.workflows);
  assert.equal(state.overflowWorkflowTotal, 3);
  ensureLogicState(state);
  assert.equal(state.overflowWorkflowTotal, 3, 're-load does not double-count');
});
