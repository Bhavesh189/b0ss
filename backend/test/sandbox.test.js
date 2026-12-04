/**
 * Sandboxed command execution (self-tooling stage 1).
 * Pure-function checks (allowlist, arg validation, docker argv, mem parsing),
 * the one-heavy-process-at-a-time slot, the local-process watchdog, and the
 * full runSandboxed path with Docker stubbed out. Mock LLM only; no real
 * Docker, no real hunt.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

// Driver on for this file only (config loads at import, after setup's env).
process.env.SANDBOX_DRIVER = 'docker';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { buildTools, runTool } = await import('../src/services/tools.js');
const { addOwnedAsset } = await import('../src/services/scope.js');
const {
  SANDBOX_ALLOWED_BINARIES,
  validateSandboxArgs,
  extractTargetArgs,
  buildDockerArgs,
  parseMemUsage,
  withHeavySlot,
  heavySlotStatus,
  watchProcess,
  runSandboxed,
  isSandboxEnabled,
  sandboxContainerName,
} = await import('../src/services/sandbox.js');
const { request, auth, signup } = t;

let alice;
let chatId;

const call = (name, args = {}) => {
  const ctx = { userId: alice.user.id, chatId, job: null };
  return runTool(ctx, buildTools(ctx), { id: 'tc1', name, arguments: JSON.stringify(args) });
};

test('setup: user, hunt, owned asset 127.0.0.1', async () => {
  alice = await signup('Sandbox Alice');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Sandbox' });
  chatId = chat.body.id;
  await addOwnedAsset(alice.user.id, { identifier: '127.0.0.1' });
  assert.equal(isSandboxEnabled(), true, 'SANDBOX_DRIVER=docker is on for this file');
});

test('allowlist: only the checksum-verified hunter tools (+ nmap/curl/dig) are runnable', () => {
  for (const bin of ['httpx', 'subfinder', 'nuclei', 'ffuf', 'katana', 'dalfox', 'nmap', 'curl', 'dig']) {
    assert.equal(validateSandboxArgs(bin, []).ok, true, bin);
  }
  assert.deepEqual(SANDBOX_ALLOWED_BINARIES, ['httpx', 'subfinder', 'nuclei', 'ffuf', 'katana', 'dalfox', 'nmap', 'curl', 'dig']);
  // katana 1.9.0 + dalfox 3.3.0 joined in the infinity round (checksum-verified,
  // see backend/tools/README.md), so they are allowed here now.
  for (const bad of ['bash', 'sh', 'python3', 'nc', 'burpsuite', '', 'subfinder;id']) {
    assert.equal(validateSandboxArgs(bad, []).ok, false, bad);
  }
});

test('arg validation: shell tricks, path escapes and absolute paths outside the workspace are refused', () => {
  assert.equal(validateSandboxArgs('httpx', ['-u', 'https://127.0.0.1']).ok, true);
  assert.equal(validateSandboxArgs('ffuf', ['-w', '/usr/share/wordlists/common.txt', '-u', 'https://127.0.0.1/FUZZ']).ok, true);
  assert.equal(validateSandboxArgs('nuclei', ['-t', '/templates/http/misconfiguration']).ok, true);
  for (const bad of [
    ['https://127.0.0.1;id'],
    ['https://127.0.0.1|cat /etc/passwd'],
    ['$(id)'],
    ['../etc/passwd'],
    ['-o', '/etc/cron.d/evil'],
    ['-o', '/data/users/other/secret'],
    ['`id`'],
  ]) {
    assert.equal(validateSandboxArgs('httpx', bad).ok, false, JSON.stringify(bad));
  }
});

test('target extraction: URLs and bare hosts are gated, flags and paths are not', () => {
  assert.deepEqual(extractTargetArgs(['-u', 'https://127.0.0.1', '-d', 'example.com', '-silent']), ['https://127.0.0.1', 'example.com']);
  assert.deepEqual(extractTargetArgs(['-w', '/usr/share/wordlists/common.txt', '-rate', '10']), []);
});

test('docker argv: hard caps, read-only rootfs, no caps, only the workspace mounted', () => {
  const argv = buildDockerArgs({ command: 'httpx', args: ['-u', 'https://127.0.0.1'], workspaceDir: '/tmp/ws', containerName: 'b0ss-sandbox-test', network: 'offline' });
  assert.ok(argv.includes('--memory') && argv.includes('512m'), 'memory cap');
  assert.ok(argv.includes('--memory-swap') && argv.includes('512m'), 'swap capped to memory (no swap escape)');
  assert.ok(argv.includes('--cpus') && argv.includes('1'), 'cpu cap');
  assert.ok(argv.includes('--pids-limit') && argv.includes('128'), 'pids cap');
  assert.ok(argv.includes('--read-only'), 'read-only rootfs');
  assert.ok(argv.includes('--cap-drop') && argv.includes('ALL'), 'no capabilities');
  assert.ok(argv.includes('--security-opt') && argv.includes('no-new-privileges'), 'no new privileges');
  assert.ok(argv.includes('--network') && argv.includes('none'), 'offline by default');
  assert.ok(argv.includes('/tmp/ws:/workspace:rw'), 'only the user workspace is mounted');
  assert.ok(!argv.some((a) => a.includes('/data')), 'no /data mount');
  assert.equal(argv.at(-4), 'b0ss/hunter-tools:latest');
  assert.equal(argv.at(-3), 'httpx');
  assert.equal(argv.at(-2), '-u');
  assert.equal(argv.at(-1), 'https://127.0.0.1');

  const scoped = buildDockerArgs({ command: 'httpx', args: ['-u', 'https://127.0.0.1'], workspaceDir: '/tmp/ws', containerName: 'b0ss-sandbox-test', network: 'scoped' });
  assert.ok(scoped.includes('bridge'), 'scoped mode uses the bridge');
  assert.ok(scoped.includes('169.254.169.254:127.0.0.1'), 'cloud metadata blackholed');
  assert.ok(scoped.includes('metadata.google.internal:127.0.0.1'), 'metadata host blackholed');
});

test('mem parsing: docker stats "12.34MiB / 512MiB"', () => {
  assert.deepEqual(parseMemUsage('12.34MiB / 512MiB'), { usedMB: 12.34, limitMB: 512 });
  assert.deepEqual(parseMemUsage('1.5GiB / 2GiB'), { usedMB: 1536, limitMB: 2048 });
  assert.equal(parseMemUsage('garbage'), null);
});

test('heavy slot: two runs serialise, one at a time', async () => {
  const order = [];
  const slow = async (name, ms) => {
    order.push(`${name}:start`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`${name}:end`);
    return name;
  };
  const [a, b] = await Promise.all([withHeavySlot(() => slow('a', 120)), withHeavySlot(() => slow('b', 10))]);
  assert.deepEqual([a, b], ['a', 'b']);
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end'], 'second run waited for the first');
  assert.equal(heavySlotStatus().running, 0, 'slot freed after both runs');
  // A failing run must not wedge the queue.
  await assert.rejects(withHeavySlot(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await withHeavySlot(async () => 'after-failure'), 'after-failure');
});

test('watchdog: a local process growing past the RSS limit is killed', async () => {
  const child = spawn(process.execPath, ['-e', 'const a=[]; setInterval(()=>{ a.push(Buffer.alloc(8*1024*1024)); }, 40); setTimeout(()=>{}, 30000);'], { stdio: 'ignore' });
  const res = await watchProcess(child, { maxRssMB: 48, pollMs: 50 });
  await new Promise((r) => child.once('exit', r));
  assert.equal(res.killed, true, 'over-limit process was killed');
  assert.ok(res.peakRssMB > 48, `peak RSS ${res.peakRssMB}MB passed the 48MB limit`);
  assert.equal(child.signalCode, 'SIGKILL');
});

test('run_command via the tool: stubbed docker run succeeds, caps in the argv', async () => {
  // runSandboxed with a stubbed exec: 'docker run' returns output, 'docker stats' stays low.
  const seen = [];
  const execStub = async (cmd, args, opts) => {
    seen.push([cmd, ...args]);
    if (args[0] === 'stats') return { stdout: '12MiB / 512MiB\n', stderr: '' };
    if (args[0] === 'kill') return { stdout: '', stderr: '' };
    if (args[0] === 'run') return { stdout: '127.0.0.1 [200]\n', stderr: '' };
    throw new Error(`unexpected docker call: ${args[0]}`);
  };
  const res = await runSandboxed({ userId: alice.user.id, chatId, command: 'httpx', args: ['-u', 'https://127.0.0.1'], workspaceDir: '/tmp/ws', execFn: execStub });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.match(res.stdout, /127\.0\.0\.1/);
  const runCall = seen.find((c) => c[1] === 'run');
  assert.ok(runCall, 'docker run was called');
  assert.ok(runCall.includes('--memory') && runCall.includes('512m'), 'caps passed to docker');
  assert.ok(runCall.includes('--network') && runCall.includes('bridge'), 'target present -> scoped network');
  assert.ok(runCall.includes('b0ss/hunter-tools:latest'));
});

test('run_command: out-of-scope target is refused before any container starts', async () => {
  const execStub = async () => { throw new Error('docker must never be called for an out-of-scope target'); };
  const res = await runSandboxed({ userId: alice.user.id, chatId, command: 'httpx', args: ['-u', 'https://example.com'], workspaceDir: '/tmp/ws', execFn: execStub });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /not in scope/i);
});

test('run_command: internal address is refused even when in scope (SSRF guard)', async () => {
  // 127.0.0.1 IS in scope here (owned asset) — but with private targets
  // disallowed (production behaviour) the sandbox still refuses it.
  // The flag is toggled off just for this check, then restored.
  const { config } = await import('../src/config/env.js');
  const prev = config.ALLOW_PRIVATE_NETWORK_TARGETS;
  config.ALLOW_PRIVATE_NETWORK_TARGETS = false;
  try {
    const res = await runSandboxed({ userId: alice.user.id, chatId, command: 'curl', args: ['http://127.0.0.1/'], workspaceDir: '/tmp/ws', execFn: async () => { throw new Error('must not run'); } });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.match(res.error, /internal/i);
  } finally {
    config.ALLOW_PRIVATE_NETWORK_TARGETS = prev;
  }
});

test('run_command: disallowed binary is refused before any container starts', async () => {
  const res = await runSandboxed({ userId: alice.user.id, chatId, command: 'bash', args: ['-c', 'id'], workspaceDir: '/tmp/ws', execFn: async () => { throw new Error('must not run'); } });
  assert.equal(res.ok, false);
  assert.match(res.error, /Not a sandboxed tool/);
});

test('run_command: watchdog kill when docker stats reports over-limit memory', async () => {
  const killed = [];
  const execStub = async (cmd, args) => {
    if (args[0] === 'stats') return { stdout: '600MiB / 512MiB\n', stderr: '' };
    if (args[0] === 'kill') {
      killed.push(args[1]);
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'run') {
      // The container "runs" until the watchdog kills it.
      await new Promise((r) => setTimeout(r, 2500));
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected docker call: ${args[0]}`);
  };
  const res = await runSandboxed({ userId: alice.user.id, chatId, command: 'nuclei', args: ['-u', 'https://127.0.0.1'], workspaceDir: '/tmp/ws', execFn: execStub });
  assert.equal(res.killedByWatchdog, true, JSON.stringify(res));
  assert.equal(res.ok, false);
  assert.match(res.note, /lighter alternative/);
  assert.equal(killed.length, 1, 'the over-limit container was killed');
});

test('run_command tool: missing docker binary fails honestly (no crash, no hang)', async () => {
  // This file runs with the driver on, but there is no docker binary on
  // this machine: the run fails with an honest error instead of crashing
  // or hanging.
  const res = await call('run_command', { command: 'httpx', args: ['-u', 'https://127.0.0.1'] });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.ok(typeof res.error === 'string' && res.error.length > 0, 'an honest error, not a crash');
});

test('container names are unique per run', () => {
  assert.notEqual(sandboxContainerName(), sandboxContainerName());
});

test('teardown', async () => {
  await t.teardown();
});
