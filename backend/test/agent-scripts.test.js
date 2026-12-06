/**
 * Agent-written scripts (human-like hunter, gap 2).
 * Mock LLM only; no real hunts. Script runs use the stubbed-execFn
 * pattern from sandbox.test.js (no Docker on this machine): the stub
 * proves the exact container argv (interpreter + workspace script path)
 * and that the scope gate still refuses out-of-scope targets first.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// Driver on for this file only (config loads at import, after setup's env).
process.env.SANDBOX_DRIVER = 'docker';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { buildTools, runTool } = await import('../src/services/tools.js');
const { addOwnedAsset } = await import('../src/services/scope.js');
const { listWorkspace } = await import('../src/services/workspaceBrowser.js');
const { listFiles } = await import('../src/services/files.js');
const {
  writeScript,
  runScript,
  listScripts,
  validateScriptName,
  MAX_SCRIPT_BYTES,
} = await import('../src/services/agentScripts.js');
const { validateSandboxArgs } = await import('../src/services/sandbox.js');
const { request, auth, signup } = t;

let alice;
let chatId;

const call = (name, args = {}) => {
  const ctx = { userId: alice.user.id, chatId, job: null };
  return runTool(ctx, buildTools(ctx), { id: 'tc1', name, arguments: JSON.stringify(args) });
};

/** Stubbed docker: 'run' echoes what it was asked to run. */
function execStubFactory(seen) {
  return async (cmd, args) => {
    seen.push([cmd, ...args]);
    if (args[0] === 'stats') return { stdout: '12MiB / 512MiB\n', stderr: '' };
    if (args[0] === 'kill') return { stdout: '', stderr: '' };
    if (args[0] === 'run') return { stdout: `ran: ${args.slice(-2).join(' ')}\n`, stderr: '' };
    throw new Error(`unexpected docker call: ${args[0]}`);
  };
}

test('setup: user, hunt, owned asset 127.0.0.1', async () => {
  alice = await signup('Scripts Alice');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Scripts' });
  chatId = chat.body.id;
  await addOwnedAsset(alice.user.id, { identifier: '127.0.0.1' });
});

test('tool registry: write_script and run_script are registered', () => {
  const ctx = { userId: alice.user.id, chatId, job: null };
  const tools = buildTools(ctx);
  for (const name of ['write_script', 'run_script']) {
    assert.ok(tools.find((x) => x.name === name), `${name} registered`);
  }
  const w = tools.find((x) => x.name === 'write_script');
  assert.deepEqual([...w.parameters.required].sort(), ['content', 'name']);
});

test('write + run a sh script in the sandbox (stubbed docker)', async () => {
  const written = await writeScript(alice.user.id, {
    name: 'probe.sh',
    content: '#!/bin/sh\necho probe $1\n',
    note: 'probe headers',
    chatId,
  });
  assert.equal(written.ok, true, JSON.stringify(written));
  assert.equal(written.language, 'sh');
  assert.equal(written.version, 1);
  assert.equal(written.path, 'scripts/probe.sh');

  const seen = [];
  const res = await runScript(alice.user.id, { name: 'probe.sh', args: ['https://127.0.0.1'], chatId, execFn: execStubFactory(seen) });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.match(res.stdout, /ran:/);
  const runCall = seen.find((c) => c[1] === 'run');
  assert.ok(runCall, 'docker run was called');
  assert.equal(runCall.at(-3), 'sh', 'sh is the container command');
  assert.equal(runCall.at(-2), '/workspace/scripts/probe.sh', 'the workspace script path is the argument');
  assert.equal(runCall.at(-1), 'https://127.0.0.1');
  assert.ok(runCall.includes('--network') && runCall.includes('bridge'), 'in-scope target -> scoped network');
});

test('write + run a python script and a bash script (stubbed docker proves the wiring)', async () => {
  await writeScript(alice.user.id, { name: 'check.py', content: 'import sys\nprint("py", sys.argv[1])\n', chatId });
  await writeScript(alice.user.id, { name: 'sweep.bash', content: '#!/bin/bash\necho bash $1\n', chatId });
  for (const [name, interpreter] of [['check.py', 'python3'], ['sweep.bash', 'bash']]) {
    const seen = [];
    const res = await runScript(alice.user.id, { name, args: ['https://127.0.0.1'], chatId, execFn: execStubFactory(seen) });
    assert.equal(res.ok, true, JSON.stringify(res));
    const runCall = seen.find((c) => c[1] === 'run');
    assert.equal(runCall.at(-3), interpreter, `${name} runs under ${interpreter}`);
    assert.equal(runCall.at(-2), `/workspace/scripts/${name}`);
  }
});

test('path-traversal script names are refused', async () => {
  for (const bad of ['../evil.sh', 'a/b.sh', '/abs.sh', 'x.sh;id', 'x.txt', '.sh', 'a'.repeat(70) + '.sh']) {
    const res = await writeScript(alice.user.id, { name: bad, content: 'echo hi\n', chatId });
    assert.equal(res.ok, false, bad);
    assert.match(res.error, /Refused script name/);
  }
  assert.equal(validateScriptName('ok-name_1.py').ok, true);
  assert.equal(validateScriptName('ok-name_1.py').language, 'python3');
});

test('oversize script is refused (64 KB cap)', async () => {
  const res = await writeScript(alice.user.id, { name: 'big.sh', content: `echo ${'x'.repeat(MAX_SCRIPT_BYTES)}`, chatId });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /over the 64 KB cap/);
  assert.equal(MAX_SCRIPT_BYTES, 64 * 1024);
});

test('reuse: overwriting a script improves it (version goes up, content changes)', async () => {
  const v1 = await writeScript(alice.user.id, { name: 'probe.sh', content: '#!/bin/sh\necho v1\n', chatId });
  assert.equal(v1.version, 2, 'second write of probe.sh is version 2');
  assert.match(v1.note ?? '', /Reused/);
  const v2 = await writeScript(alice.user.id, { name: 'probe.sh', content: '#!/bin/sh\necho v2 improved\n', note: 'added header check', chatId });
  assert.equal(v2.version, 3);
  const scripts = await listScripts(alice.user.id);
  const probe = scripts.find((s) => s.name === 'probe.sh');
  assert.ok(probe, 'probe.sh listed');
  assert.equal(probe.version, 3);
  assert.equal(probe.note, 'added header check');
  assert.equal(probe.language, 'sh');
});

test('scripts appear in the Library listing (workspace + Library category)', async () => {
  const ws = await listWorkspace(alice.user.id, { path: 'scripts' });
  assert.ok(ws.items.some((e) => e.name === 'probe.sh'), 'scripts/ shows in list_dir');
  assert.ok(ws.items.some((e) => e.name === 'check.py'), 'check.py shows in list_dir');
  const lib = await listFiles(alice.user.id, { category: 'script', limit: '50' });
  assert.ok(lib.items.some((f) => f.name === 'probe.sh'), `probe.sh in Library script category: ${JSON.stringify(lib.items.map((f) => f.name))}`);
  const viaTool = await call('list_library', { category: 'script' });
  assert.equal(viaTool.ok, true, JSON.stringify(viaTool));
  assert.ok(viaTool.files.some((f) => f.name === 'probe.sh'), 'list_library tool sees scripts');
});

test('run_script via the tool: no Docker here fails honestly, no crash', async () => {
  const res = await call('run_script', { name: 'probe.sh', args: [] });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.ok(typeof res.error === 'string' && res.error.length > 0, 'an honest error, not a crash');
});

test('out-of-scope target in script args is refused before any container starts', async () => {
  const res = await runScript(alice.user.id, {
    name: 'probe.sh',
    args: ['https://example.com'],
    chatId,
    execFn: async () => { throw new Error('docker must never be called for an out-of-scope target'); },
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /not in scope/i);
});

test('gate preserved (old-code behaviour): sh is not a sandboxed tool without a verified script path', () => {
  // Old code refused `sh` outright; the new exception only opens when the
  // caller supplies the exact verified workspace script path.
  assert.equal(validateSandboxArgs('sh', ['/workspace/scripts/probe.sh']).ok, false);
  assert.equal(validateSandboxArgs('python3', ['/workspace/scripts/check.py']).ok, false);
  assert.equal(validateSandboxArgs('sh', ['/workspace/scripts/probe.sh'], { scriptPath: '/workspace/scripts/probe.sh' }).ok, true);
  assert.equal(validateSandboxArgs('sh', ['/workspace/scripts/other.sh'], { scriptPath: '/workspace/scripts/probe.sh' }).ok, false);
  assert.equal(validateSandboxArgs('sh', ['/etc/passwd'], { scriptPath: '/workspace/scripts/probe.sh' }).ok, false);
});

test('teardown', async () => {
  await t.teardown();
});
