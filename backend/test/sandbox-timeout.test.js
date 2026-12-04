/**
 * Sandbox timeout hardening (infinity round fix).
 *
 * A hung tool must return, not hang the turn: `docker run` forwards SIGTERM
 * to the container and waits, and a PID-1 tool may ignore the default
 * SIGTERM (dalfox did — a scan ran 30+ min past the 10-min timeout), so the
 * exec timeout alone never returned. runSandboxed now also SIGKILLs the
 * container on timeout. Mock LLM only; Docker is stubbed out via execFn.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// Short timeout for this file only (config loads at import, after setup's env).
process.env.SANDBOX_DRIVER = 'docker';
process.env.SANDBOX_TIMEOUT_MS = '150';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { runSandboxed } = await import('../src/services/sandbox.js');
const { addOwnedAsset } = await import('../src/services/scope.js');
const { request, auth, signup } = t;

let alice;
let chatId;

function stubExec(calls, { hang = false } = {}) {
  return (file, args, _opts) => {
    calls.push({ file, args });
    const [cmd, ...rest] = args;
    if (cmd === 'stats') return Promise.resolve({ stdout: '10MiB / 512MiB\n', stderr: '' });
    if (cmd === 'kill') return Promise.resolve({ stdout: '', stderr: '' });
    if (hang) return new Promise(() => {}); // never settles, like the hung dalfox run
    return Promise.resolve({ stdout: 'fast ok\n', stderr: '' });
  };
}

test('setup: user, hunt, owned asset 127.0.0.1', async () => {
  alice = await signup('Sandbox Timeout');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Sandbox timeout' });
  chatId = chat.body.id;
  await addOwnedAsset(alice.user.id, { identifier: '127.0.0.1' });
});

test('a hung tool times out, kills its container, and returns an error', async () => {
  const calls = [];
  const started = Date.now();
  const res = await runSandboxed({
    userId: alice.user.id, chatId, command: 'nuclei', args: ['-u', 'https://127.0.0.1'],
    workspaceDir: '/tmp/ws-timeout', execFn: stubExec(calls, { hang: true }),
  });
  const tookMs = Date.now() - started;
  assert.equal(res.ok, false);
  assert.match(res.error, /timed out/i);
  assert.ok(tookMs < 5000, `returned in ${tookMs}ms (not the 10-min default)`);
  const kills = calls.filter((c) => c.args[0] === 'kill');
  assert.equal(kills.length, 1, 'the container was SIGKILLed once');
  assert.match(kills[0].args[1], /^b0ss-sandbox-/);
});

test('a fast tool is unaffected (no kill, result returned)', async () => {
  const calls = [];
  const res = await runSandboxed({
    userId: alice.user.id, chatId, command: 'nuclei', args: ['-u', 'https://127.0.0.1'],
    workspaceDir: '/tmp/ws-timeout', execFn: stubExec(calls),
  });
  assert.equal(res.ok, true);
  assert.match(res.stdout, /fast ok/);
  assert.equal(calls.filter((c) => c.args[0] === 'kill').length, 0, 'no kill for a fast run');
});

test('teardown', async () => { await t.teardown(); });
