/**
 * Compaction must never split a tool-call group (infinity round fix).
 *
 * Both hunt-1 attempts died on the provider 400 "role='tool' message with
 * tool_call_id='...' has no matching assistant message with tool_calls":
 * compactHistory kept the last 8 messages, and when the cut landed inside an
 * assistant(tool_calls) + tool-results group, the tail started with tool
 * messages whose assistant message had been summarised away. alignedTail
 * extends the tail backwards to the owning assistant message; compactHistory
 * uses it on both the summary and the fallback paths.
 *
 * Mock LLM only; the summary call hits the canned mock branch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { alignedTail, compactHistory } = await import('../src/services/agent.js');

const tc = (id, name, args = {}) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const asst = (id, name) => ({ role: 'assistant', content: null, tool_calls: [tc(id, name)] });
const tool = (id, content) => ({ role: 'tool', tool_call_id: id, content });
const user = (content) => ({ role: 'user', content });

/** The provider's invariant: every tool message has its assistant message in the same array. */
function assertToolGroupsIntact(messages) {
  const declared = new Set();
  for (const m of messages) for (const c of m.tool_calls ?? []) declared.add(c.id);
  for (const m of messages) {
    if (m.role === 'tool') assert.ok(declared.has(m.tool_call_id), `tool ${m.tool_call_id} has no assistant message with tool_calls`);
  }
}

test('alignedTail: a tail that would start mid-group grows to the owning assistant', () => {
  // 3 rounds of 1 assistant + 2 tools = 9 messages; last 8 starts with a tool.
  const msgs = [user('hunt x')];
  for (let r = 0; r < 3; r++) {
    msgs.push(asst(`c${r}`, 'http_fetch'), tool(`c${r}`, `result ${r} a`), tool(`c${r}`, `result ${r} b`));
  }
  // Last 8 of 10 messages starts at index 2 (a tool message).
  const { head, tail } = alignedTail(msgs, 8);
  assert.equal(tail[0].role, 'assistant');
  assertToolGroupsIntact(tail);
  assert.equal(head.length, 1); // only the user message was summarised away
  assert.equal(tail.length, 9);
});

test('alignedTail: a clean cut is unchanged, and a user-first tail is unchanged', () => {
  const msgs = [user('hunt x')];
  for (let r = 0; r < 4; r++) msgs.push(asst(`d${r}`, 'http_fetch'), tool(`d${r}`, `result ${r}`));
  // 9 messages; last 8 starts at index 1, an assistant message.
  const { tail } = alignedTail(msgs, 8);
  assert.equal(tail.length, 8);
  assert.equal(tail[0].role, 'assistant');
  assertToolGroupsIntact(tail);
});

test('compactHistory: a long hunt compacts to a summary + an intact tail', async () => {
  // 3-message groups (assistant + 2 tools): the last-8 cut lands mid-group,
  // which is exactly the cut that used to 400 the provider.
  const pad = 'x'.repeat(9000);
  const msgs = [user('Hunt this program in depth')];
  for (let r = 0; r < 12; r++) {
    msgs.push(
      { role: 'assistant', content: null, tool_calls: [tc(`e${r}a`, 'http_fetch'), tc(`e${r}b`, 'http_fetch')] },
      tool(`e${r}a`, `body ${pad}`),
      tool(`e${r}b`, `headers ${pad}`),
    );
  }
  assert.ok(JSON.stringify(msgs).length / 4 > 38400, 'fixture is over the compaction threshold');
  const out = await compactHistory(msgs);
  assert.equal(out[0].role, 'system');
  assert.match(out[0].content, /Summary of earlier/);
  assert.ok(out.length < msgs.length, 'compaction shrinks the transcript');
  assertToolGroupsIntact(out);
  assert.notEqual(out[1]?.role, 'tool', 'tail never starts with a tool message');
});

test('compactHistory: the summary keeps the hunt goal even when the system prompt fills the head', async () => {
  // The head starts with a 12K+ char system prompt, so without the fix the
  // summarise input is all system prompt and the summary loses the goal
  // (hunter-depth round: the mock then lost which hunt it was scripting and
  // the hunt stalled at 27/42 with a generic reply).
  const bigSystem = `You are B0SS. ${'hunt instructions '.repeat(800)}`;
  const msgs = [
    { role: 'system', content: bigSystem },
    user('hello there'),
    { role: 'assistant', content: 'Hi.' },
    user('hunter depth leads test on the demo target'),
  ];
  const pad = 'x'.repeat(9000);
  for (let r = 0; r < 12; r++) {
    msgs.push(
      { role: 'assistant', content: null, tool_calls: [tc(`g${r}a`, 'http_fetch'), tc(`g${r}b`, 'http_fetch')] },
      tool(`g${r}a`, `body ${pad}`),
      tool(`g${r}b`, `headers ${pad}`),
    );
  }
  assert.ok(JSON.stringify(msgs).length / 4 > 38400, 'fixture is over the compaction threshold');
  const out = await compactHistory(msgs);
  assert.equal(out[0].role, 'system');
  assert.match(out[0].content, /hunter depth leads test/, 'summary must carry the hunt goal');
  assertToolGroupsIntact(out);
});

test('compactHistory: below the threshold the transcript is untouched', async () => {
  const msgs = [user('hi'), asst('f1', 'http_fetch'), tool('f1', 'ok')];
  const out = await compactHistory(msgs);
  assert.deepEqual(out, msgs);
});

test('teardown', async () => { await t.teardown(); });
