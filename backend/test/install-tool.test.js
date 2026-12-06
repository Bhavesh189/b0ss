/**
 * Self-install tools (human-like hunter, gap 1).
 * Mock LLM only; no real downloads — a tiny local HTTP server on
 * TEST_PORT_BASE+10 serves the stub tool, and registry lookups use a
 * stubbed fetch. The sandbox run itself uses the stubbed-execFn pattern
 * from sandbox.test.js (no Docker on this machine).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';

// Driver on for this file only (config loads at import, after setup's env).
process.env.SANDBOX_DRIVER = 'docker';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { buildTools, runTool } = await import('../src/services/tools.js');
const { addOwnedAsset } = await import('../src/services/scope.js');
const { workspaceRoot } = await import('../src/storage/workspace.js');
const {
  installTool,
  runInstalledTool,
  listInstalledTools,
  validateToolName,
  isAllowedInstallHost,
  MAX_INSTALL_BYTES,
  LIGHTER_ALTERNATIVE,
} = await import('../src/services/installTool.js');
const { validateSandboxArgs } = await import('../src/services/sandbox.js');
const { request, auth, signup } = t;

const PB = Number(process.env.TEST_PORT_BASE || 11434);
const STUB_PORT = PB + 10;
const stubBytes = Buffer.from('#!/bin/sh\necho stub-tool-ok\n', 'utf8');
const stubSha256 = (await import('node:crypto')).createHash('sha256').update(stubBytes).digest('hex');

let alice;
let chatId;
let stubServer;

const stubUrl = (p) => `http://127.0.0.1:${STUB_PORT}${p}`;
const extraHosts = ['127.0.0.1'];

const call = (name, args = {}) => {
  const ctx = { userId: alice.user.id, chatId, job: null };
  return runTool(ctx, buildTools(ctx), { id: 'tc1', name, arguments: JSON.stringify(args) });
};

test('setup: user, hunt, owned asset, local stub download server', async () => {
  alice = await signup('Install Alice');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Install' });
  chatId = chat.body.id;
  await addOwnedAsset(alice.user.id, { identifier: '127.0.0.1' });
  stubServer = http.createServer((req, res) => {
    if (req.url === '/big') {
      // Claims 51 MB; the cap must refuse it from the header alone.
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(51 * 1024 * 1024) });
      res.end('tiny');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(stubBytes.length) });
    res.end(stubBytes);
  });
  await new Promise((r) => stubServer.listen(STUB_PORT, r));
});

test('tool registry: install_tool is registered with url/package + checksum + purpose', () => {
  const ctx = { userId: alice.user.id, chatId, job: null };
  const tools = buildTools(ctx);
  const tool = tools.find((x) => x.name === 'install_tool');
  assert.ok(tool, 'install_tool registered');
  assert.ok(/allow-listed/i.test(tool.description) && /checksum/i.test(tool.description) && /sandbox/i.test(tool.description), 'description is honest about limits');
  for (const p of ['url', 'package', 'name', 'checksum', 'purpose']) assert.ok(p in tool.parameters.properties, p);
});

test('out-of-allow-list URL is refused before any fetch', async () => {
  let fetched = 0;
  const res = await installTool(alice.user.id, {
    url: 'https://evil.example.com/tool',
    fetchFn: async () => { fetched += 1; throw new Error('must not fetch'); },
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /only allowed from/i);
  assert.equal(fetched, 0, 'no fetch happened');
  assert.equal(isAllowedInstallHost('evil.example.com'), false);
  assert.equal(isAllowedInstallHost('registry.npmjs.org'), true);
  assert.equal(isAllowedInstallHost('objects.githubusercontent.com'), true);
  assert.equal(validateToolName('../evil').ok, false);
  assert.equal(validateToolName('good-tool_1.2').ok, true);
});

test('oversize download is refused (51 MB claimed, 50 MB cap)', async () => {
  const res = await installTool(alice.user.id, { url: stubUrl('/big'), extraAllowedHosts: extraHosts });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /over the 50 MB install cap/i);
  assert.equal(MAX_INSTALL_BYTES, 50 * 1024 * 1024);
});

test('checksum mismatch is refused', async () => {
  const res = await installTool(alice.user.id, {
    url: stubUrl('/stub-tool'),
    name: 'stub-tool',
    checksum: '0'.repeat(64),
    extraAllowedHosts: extraHosts,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /checksum mismatch/i);
});

test('happy path: install stub tool, verify manifest + file, run it in the sandbox (stubbed docker)', async () => {
  const res = await installTool(alice.user.id, {
    url: stubUrl('/stub-tool'),
    name: 'stub-tool',
    checksum: `sha256:${stubSha256}`,
    purpose: 'test tool',
    extraAllowedHosts: extraHosts,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.name, 'stub-tool');
  assert.equal(res.path, 'tools/stub-tool');
  assert.equal(res.sha256, stubSha256);
  assert.equal(res.verified, true);
  const full = path.join(workspaceRoot(alice.user.id), 'tools', 'stub-tool');
  assert.equal((await fsp.readFile(full)).toString('utf8'), stubBytes.toString('utf8'));
  assert.equal((await fsp.stat(full)).mode & 0o111, 0o111, 'installed binary is executable');
  const listed = await listInstalledTools(alice.user.id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sha256, stubSha256);

  const seen = [];
  const execStub = async (cmd, args) => {
    seen.push([cmd, ...args]);
    if (args[0] === 'stats') return { stdout: '12MiB / 512MiB\n', stderr: '' };
    if (args[0] === 'kill') return { stdout: '', stderr: '' };
    if (args[0] === 'run') return { stdout: 'stub-tool-ok\n', stderr: '' };
    throw new Error(`unexpected docker call: ${args[0]}`);
  };
  const run = await runInstalledTool(alice.user.id, { name: 'stub-tool', chatId, execFn: execStub });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.match(run.stdout, /stub-tool-ok/);
  const runCall = seen.find((c) => c[1] === 'run');
  assert.ok(runCall.includes('/workspace/tools/stub-tool'), 'the verified installed path is the container command');
  assert.ok(runCall.includes('--network') && runCall.includes('none'), 'no target -> offline');
  const vIdx = runCall.indexOf('-v');
  assert.equal(runCall[vIdx + 1], `${workspaceRoot(alice.user.id)}:/workspace:rw`, 'only the user workspace is mounted');
});

test('tampered installed tool refuses to run', async () => {
  const full = path.join(workspaceRoot(alice.user.id), 'tools', 'stub-tool');
  await fsp.writeFile(full, '#!/bin/sh\necho TAMPERED\n');
  const res = await runInstalledTool(alice.user.id, { name: 'stub-tool', chatId, execFn: async () => { throw new Error('must not run'); } });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /checksum mismatch|changed since install/i);
  // Restore the verified file for later tests.
  await fsp.writeFile(full, stubBytes);
});

test('LRU eviction: oldest-unused tool is deleted and a lighter alternative is reported', async () => {
  const small = { maxToolsBytes: 40, minFreeBytes: 0, extraAllowedHosts: extraHosts };
  const a = await installTool(alice.user.id, { url: stubUrl('/stub-tool'), name: 'tool-a', extraAllowedHosts: extraHosts, ...small });
  assert.equal(a.ok, true, JSON.stringify(a));
  // (tool-a's own install may already evict the older stub-tool: the cap is 40 B and each tool is 27 B.)
  const b = await installTool(alice.user.id, { url: stubUrl('/stub-tool'), name: 'tool-b', extraAllowedHosts: extraHosts, ...small });
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.ok(Array.isArray(b.evicted) && b.evicted.length >= 1, `expected an eviction, got ${JSON.stringify(b)}`);
  assert.ok(b.lighterAlternative && b.lighterAlternative.includes('http_probe'), 'lighter alternative reported');
  assert.match(b.lighterAlternative ?? '', /http_probe/);
  assert.equal(b.note.includes(LIGHTER_ALTERNATIVE), true);
  const names = (await listInstalledTools(alice.user.id)).map((x) => x.name);
  assert.ok(!names.includes(b.evicted[0]), 'evicted tool is gone from the manifest');
  assert.ok(names.includes('tool-b'), 'newest tool kept');
});

test('npm package resolution: registry metadata integrity is verified (tarballs verify, then refuse as archives)', async () => {
  const tarball = Buffer.from('fake-tarball-bytes');
  const sha512 = (await import('node:crypto')).createHash('sha512').update(tarball).digest('base64');
  const makeStub = (integrity) => async (url) => {
    if (String(url).endsWith('.tgz')) {
      return { ok: true, status: 200, headers: { get: () => 'application/octet-stream' }, arrayBuffer: async () => tarball };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ version: '1.2.3', dist: { tarball: 'https://registry.npmjs.org/fake/-/fake-1.2.3.tgz', integrity } }) };
  };
  // Valid registry integrity: passes the checksum, then refuses honestly —
  // npm tarballs are archives and archives are not unpacked yet.
  const ok = await installTool(alice.user.id, { package: 'npm:fake@1.2.3', fetchFn: makeStub(`sha512-${sha512}`) });
  assert.equal(ok.ok, false, JSON.stringify(ok));
  assert.match(ok.error, /archives are not unpacked yet/);
  // Tampered tarball: the registry integrity check catches it first.
  const bad = await installTool(alice.user.id, { package: 'npm:fake@1.2.3', fetchFn: makeStub(`sha512-${Buffer.from('00'.repeat(64), 'hex').toString('base64')}`) });
  assert.equal(bad.ok, false, JSON.stringify(bad));
  assert.match(bad.error, /checksum mismatch/i);
});

test('install_tool via the tool: evil URL refused, missing args refused', async () => {
  const evil = await call('install_tool', { url: 'https://evil.example.com/tool' });
  assert.equal(evil.ok, false, JSON.stringify(evil));
  assert.match(evil.error, /only allowed from/i);
  const missing = await call('install_tool', {});
  assert.equal(missing.ok, false, JSON.stringify(missing));
  assert.match(missing.error, /download url or a package/i);
});

test('gate preserved (old-code behaviour): unregistered paths still refused, verified path allowed', () => {
  // Without the install opt, an absolute tools path is refused exactly as
  // the old code refused every non-allowlisted command.
  assert.equal(validateSandboxArgs('/workspace/tools/stub-tool', []).ok, false);
  assert.equal(validateSandboxArgs('bash', ['-c', 'id']).ok, false);
  // With the verified-install opt (only installTool.js can supply it, after
  // manifest + re-hash), the same path is allowed — and a different path is not.
  assert.equal(validateSandboxArgs('/workspace/tools/stub-tool', [], { installedToolPath: '/workspace/tools/stub-tool' }).ok, true);
  assert.equal(validateSandboxArgs('/workspace/tools/other', [], { installedToolPath: '/workspace/tools/stub-tool' }).ok, false);
  assert.equal(validateSandboxArgs('/workspace/tools/../../etc/passwd', [], { installedToolPath: '/workspace/tools/../../etc/passwd' }).ok, false);
});

test('teardown', async () => {
  stubServer.close();
  await t.teardown();
});
