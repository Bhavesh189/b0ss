/**
 * Sandbox workspace mount on Docker-socket hosts (human-hunter round).
 *
 * Regression test for a bug found by live verification 2026-12-07: the api
 * talks to the HOST's Docker daemon, so a sandbox `-v` source is resolved
 * on the host. When the api runs in a container whose data dir is a bind
 * mount (Oracle: container /data == host /opt/b0ss/data), the container
 * path does not exist on the host — Docker silently creates an empty dir
 * there and the sandbox sees an empty workspace, so agent-written scripts
 * and installed tools were invisible inside sandbox containers. HOST_DATA_DIR
 * is the host-side path of DATA_DIR; the mount source is translated, the
 * in-container /workspace path is unchanged. Mock LLM only; Docker stubbed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// Driver on + host data dir for this file only (config loads at import,
// after setup's env — setup sets DATA_DIR to its own tmp dir).
process.env.SANDBOX_DRIVER = 'docker';
process.env.HOST_DATA_DIR = '/opt/b0ss/data';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { addOwnedAsset } = await import('../src/services/scope.js');
const { config } = await import('../src/config/env.js');
const { hostWorkspaceDir, buildDockerArgs, runSandboxed } = await import('../src/services/sandbox.js');
const { workspaceRoot } = await import('../src/storage/workspace.js');
const { request, auth, signup } = t;

let alice;
let chatId;

test('setup: user, hunt, owned asset 127.0.0.1', async () => {
  alice = await signup('Host Path Alice');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Host Path' });
  chatId = chat.body.id;
  await addOwnedAsset(alice.user.id, { identifier: '127.0.0.1' });
  assert.equal(config.HOST_DATA_DIR, '/opt/b0ss/data', 'HOST_DATA_DIR is set for this file');
  assert.match(config.DATA_DIR, /b0ss-test-/, 'DATA_DIR is the setup tmp dir');
});

test('hostWorkspaceDir: paths under DATA_DIR translate to the host path', () => {
  const opts = { dataDir: '/tmp/b0ss-hostpath-data', hostDataDir: '/opt/b0ss/data' };
  assert.equal(
    hostWorkspaceDir('/tmp/b0ss-hostpath-data/users/aaaaaaaaaaaaaaaaaaaaaaaa/workspace', opts),
    '/opt/b0ss/data/users/aaaaaaaaaaaaaaaaaaaaaaaa/workspace',
  );
  // The data dir itself maps to the host root.
  assert.equal(hostWorkspaceDir('/tmp/b0ss-hostpath-data', opts), '/opt/b0ss/data');
  // A trailing slash on either side changes nothing.
  assert.equal(
    hostWorkspaceDir('/tmp/b0ss-hostpath-data/users/x/workspace/', opts),
    '/opt/b0ss/data/users/x/workspace',
  );
});

test('hostWorkspaceDir: outside DATA_DIR, or no host dir, nothing changes', () => {
  const opts = { dataDir: '/tmp/b0ss-hostpath-data', hostDataDir: '/opt/b0ss/data' };
  assert.equal(hostWorkspaceDir('/tmp/other-place/workspace', opts), '/tmp/other-place/workspace');
  assert.equal(hostWorkspaceDir('/tmp/b0ss-hostpath-data-evil/workspace', opts), '/tmp/b0ss-hostpath-data-evil/workspace', 'prefix lookalikes are not translated');
  assert.equal(
    hostWorkspaceDir('/tmp/b0ss-hostpath-data/users/x/workspace', { dataDir: '/tmp/b0ss-hostpath-data', hostDataDir: '' }),
    '/tmp/b0ss-hostpath-data/users/x/workspace',
  );
});

test('buildDockerArgs: the -v source is the host path when HOST_DATA_DIR is set', () => {
  const ws = workspaceRoot(alice.user.id);
  assert.ok(ws.startsWith(config.DATA_DIR), `workspace ${ws} is under DATA_DIR ${config.DATA_DIR}`);
  const argv = buildDockerArgs({ command: 'httpx', args: [], workspaceDir: ws, containerName: 'b0ss-sandbox-test', network: 'offline' });
  const mount = argv[argv.indexOf('-v') + 1];
  assert.equal(mount, `${config.HOST_DATA_DIR}/users/${alice.user.id}/workspace:/workspace:rw`, 'mount source translated to the host path');
  assert.ok(!mount.startsWith(`${config.DATA_DIR}/`), 'no container path leaks into the mount source');
});

test('runSandboxed: stubbed docker run mounts the host workspace path', async () => {
  const seen = [];
  const execStub = async (cmd, args) => {
    seen.push([cmd, ...args]);
    if (args[0] === 'stats') return { stdout: '12MiB / 512MiB\n', stderr: '' };
    if (args[0] === 'kill') return { stdout: '', stderr: '' };
    if (args[0] === 'run') return { stdout: 'ok\n', stderr: '' };
    throw new Error(`unexpected docker call: ${args[0]}`);
  };
  const ws = workspaceRoot(alice.user.id);
  const res = await runSandboxed({ userId: alice.user.id, chatId, command: 'httpx', args: ['-u', 'https://127.0.0.1'], workspaceDir: ws, execFn: execStub });
  assert.equal(res.ok, true, JSON.stringify(res));
  const runCall = seen.find((c) => c[1] === 'run');
  assert.ok(runCall, 'docker run was called');
  const mount = runCall[runCall.indexOf('-v') + 1];
  assert.equal(mount, `${config.HOST_DATA_DIR}/users/${alice.user.id}/workspace:/workspace:rw`);
});

test('teardown', async () => {
  await t.teardown();
});
