/**
 * Cycle 13 Fix A — scope + credentials P0.
 * Asset-exact matching, per-hunt single-source binding (no merged
 * cross-program testing), method-aware deny on every fetch path,
 * credential stripping on cross-origin/downgrade redirects, vault host
 * binding, deep log/echo redaction, SSRF any-private + DNS pinning,
 * streamed response cap. Mock/local only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const scope = await import('../src/services/scope.js');
const { assetMatches, isInScope, resolveScope, bindHuntScope, addOwnedAsset, safeFetch, isBlockedIp, resolvePublicAddresses, setScopeDnsLookup, createPinnedLookup } = scope;
const { saveHuntScope } = await import('../src/services/publicPrograms.js');
const { ArmoryProgram } = await import('../src/db/models/secrets.js');
const { headersForRedirect, scopeCheckedFetch, matchesDenyRule } = await import('../src/services/brakes.js');
const { redactForLog } = await import('../src/lib/redact.js');
const { buildTools, runTool, logToolCall, listActivity } = await import('../src/services/tools.js');
const { buildCoverageChecklist } = await import('../src/services/huntCoverage.js');
const { sandboxMethod, extractTargetArgs } = await import('../src/services/sandbox.js');

const mkChat = async (user) => (await request.post('/v1/chats').set(auth(user.token)).send({})).body.id;

// ---------------------------------------------------------------- matrix
test('asset-exact matrix: scheme/host/port/path, wildcard != apex, tricks rejected', () => {
  const cases = [
    // URL asset: scheme + default port + path prefix (segment boundary)
    [{ identifier: 'https://api.example.com/app' }, 'https://api.example.com/app', true],
    [{ identifier: 'https://api.example.com/app' }, 'https://api.example.com/app/users/1', true],
    [{ identifier: 'https://api.example.com/app' }, 'https://api.example.com/apple', false],
    [{ identifier: 'https://api.example.com/app' }, 'https://api.example.com/', false],
    [{ identifier: 'https://api.example.com/app' }, 'http://api.example.com/app', false],
    [{ identifier: 'https://api.example.com/app' }, 'https://api.example.com:8443/app', false],
    [{ identifier: 'https://api.example.com/app' }, 'https://api.example.com:443/app', true],
    [{ identifier: 'http://api.example.com' }, 'http://api.example.com:80/x', true],
    [{ identifier: 'http://api.example.com' }, 'https://api.example.com/x', false],
    // Bare host: exact host only, any scheme/port/path
    [{ identifier: 'api.example.com' }, 'https://api.example.com:8443/anything', true],
    [{ identifier: 'api.example.com' }, 'https://sub.api.example.com/', false],
    [{ identifier: 'api.example.com' }, 'https://example.com/', false],
    [{ identifier: 'api.example.com:8443/admin' }, 'https://api.example.com:8443/admin/x', true],
    [{ identifier: 'api.example.com:8443/admin' }, 'https://api.example.com/admin', false],
    // Wildcard: subdomains only, never apex; scheme/path may ride along
    [{ identifier: '*.example.com', assetType: 'wildcard' }, 'https://api.example.com/', true],
    [{ identifier: '*.example.com', assetType: 'wildcard' }, 'https://a.b.example.com/', true],
    [{ identifier: '*.example.com', assetType: 'wildcard' }, 'https://example.com/', false],
    [{ identifier: 'https://*.example.com/app' }, 'https://api.example.com/app/x', true],
    [{ identifier: 'https://*.example.com/app' }, 'http://api.example.com/app', false],
    [{ identifier: 'https://*.example.com/app' }, 'https://example.com/app', false],
    // CIDR v4/v6
    [{ identifier: '203.0.113.0/24', assetType: 'cidr' }, 'https://203.0.113.9/', true],
    [{ identifier: '203.0.113.0/24', assetType: 'cidr' }, 'https://203.0.114.9/', false],
    [{ identifier: '2001:db8::/32', assetType: 'cidr' }, 'https://[2001:db8::1]/', true],
    // Non-network asset types never match a host
    [{ identifier: 'com.example.app', assetType: 'android' }, 'https://com.example.app/', false],
    // Tricks
    [{ identifier: 'api.example.com' }, 'https://api.example.com@evil.com/', false],
    [{ identifier: 'api.example.com' }, 'https://api.example.com\\@evil.com/', false],
    [{ identifier: 'api.example.com' }, 'https://%61pi.example.com/', false],
    [{ identifier: 'https://api.example.com/app' }, 'https://api.example.com/app%2f..%2fadmin', false],
    [{ identifier: 'https://api.example.com/app' }, 'https://api.example.com/%61pp/x', true],
    [{ identifier: 'api.example.com' }, 'javascript://api.example.com/', false],
    // Trailing dot is the same host
    [{ identifier: 'api.example.com' }, 'https://api.example.com./x', true],
  ];
  for (const [asset, target, expected] of cases) {
    assert.equal(assetMatches(asset, target), expected, `${asset.identifier} vs ${target}`);
  }
  // Host-only tools: scheme/path do not bind, host/wildcard do; port binds when named
  assert.equal(assetMatches({ identifier: 'https://api.example.com/app' }, 'api.example.com', { hostOnly: true }), true);
  assert.equal(assetMatches({ identifier: '*.example.com' }, 'example.com', { hostOnly: true }), false);
  assert.equal(assetMatches({ identifier: 'https://api.example.com' }, 'api.example.com', { hostOnly: true, port: 8443 }), false);
  assert.equal(assetMatches({ identifier: 'api.example.com' }, 'api.example.com', { hostOnly: true, port: 8443 }), true);
});

test('deny matching is broader than allow and method-aware', () => {
  assert.equal(matchesDenyRule({ identifier: 'admin.example.com' }, { url: 'https://sub.admin.example.com/', method: 'GET' }), true);
  assert.equal(matchesDenyRule({ identifier: '*.example.com' }, { url: 'https://example.com/', method: 'GET' }), true, 'wildcard deny covers apex');
  assert.equal(matchesDenyRule({ identifier: 'https://api.example.com/admin' }, { url: 'http://api.example.com:8080/%2561dmin', method: 'GET' }), true, 'scheme/port-insensitive, deep-decoded');
  assert.equal(matchesDenyRule({ identifier: 'https://api.example.com/admin' }, { url: 'https://api.example.com/administrator', method: 'GET' }), false, 'segment boundary');
  assert.equal(matchesDenyRule({ identifier: 'api.example.com', methods: ['POST'] }, { url: 'https://api.example.com/', method: 'POST' }), true);
  assert.equal(matchesDenyRule({ identifier: 'api.example.com', methods: ['POST'] }, { url: 'https://api.example.com/', method: 'GET' }), false);
  assert.equal(matchesDenyRule({ identifier: 'api.example.com', methods: ['POST'] }, { url: 'https://api.example.com/' }), true, 'unknown method fails closed');
});

// ------------------------------------------------------- per-hunt binding
let alice;
let progA;
let progB;
test('setup: user with two Armory programs + owned asset', async () => {
  alice = await signup('Cycle13 Alice');
  progA = await ArmoryProgram.create({
    userId: alice.user.id, platform: 'hackerone', platformProgramId: 'c13-a', handle: 'a', name: 'Program A',
    scopes: [
      { id: 'a1', assetType: 'wildcard', identifier: '*.a.example.com', inScope: true },
      { id: 'a2', assetType: 'url', identifier: 'admin.a.example.com', inScope: false },
    ],
  });
  progB = await ArmoryProgram.create({
    userId: alice.user.id, platform: 'bugcrowd', platformProgramId: 'c13-b', handle: 'b', name: 'Program B',
    scopes: [{ id: 'b1', assetType: 'url', identifier: 'api.b.example.com', inScope: true }],
  });
  await addOwnedAsset(alice.user.id, { identifier: 'owned.example.com' });
});

test('unbound multi-source hunt authorises nothing; binding isolates sources', async () => {
  const chat = await mkChat(alice);
  const unbound = await resolveScope(alice.user.id, { chatId: chat });
  assert.equal(unbound.binding.needsBinding, true);
  assert.deepEqual(unbound.assets, []);
  assert.equal(await isInScope(alice.user.id, 'https://api.a.example.com/', { chatId: chat }), false);
  assert.equal(await isInScope(alice.user.id, 'https://api.b.example.com/', { chatId: chat }), false);
  assert.equal(await isInScope(alice.user.id, 'https://owned.example.com/', { chatId: chat }), false);

  // Bind to program A: B and owned are out, A wildcard exact, deny wins.
  await bindHuntScope(alice.user.id, chat, { kind: 'armory', programId: String(progA._id) });
  assert.equal(await isInScope(alice.user.id, 'https://api.a.example.com/', { chatId: chat }), true);
  assert.equal(await isInScope(alice.user.id, 'https://a.example.com/', { chatId: chat }), false, 'wildcard != apex');
  assert.equal(await isInScope(alice.user.id, 'https://admin.a.example.com/', { chatId: chat }), false, 'deny wins');
  assert.equal(await isInScope(alice.user.id, 'https://api.b.example.com/', { chatId: chat }), false, 'cross-program refused');
  assert.equal(await isInScope(alice.user.id, 'https://owned.example.com/', { chatId: chat }), false, 'owned refused in program hunt');
  const bound = await resolveScope(alice.user.id, { chatId: chat });
  assert.ok(bound.assets.every((a) => a.source === 'armory' && a.programId === String(progA._id)));
  const checklist = buildCoverageChecklist(bound);
  assert.ok(checklist.assets.every((id) => id.includes('a.example.com')), 'coverage = bound source only');
});

test('public-program hunt and owned hunt never merge', async () => {
  const progChat = await mkChat(alice);
  await saveHuntScope(alice.user.id, progChat, {
    platform: 'hackerone', handle: 'pub', name: 'Pub', url: 'https://hackerone.com/pub',
    inScope: [{ identifier: '*.pub.example.com', assetType: 'wildcard' }],
    outOfScope: [{ identifier: 'admin.pub.example.com', assetType: 'url' }],
    rules: '',
  });
  assert.equal(await isInScope(alice.user.id, 'https://api.pub.example.com/', { chatId: progChat }), true);
  assert.equal(await isInScope(alice.user.id, 'https://api.a.example.com/', { chatId: progChat }), false);
  assert.equal(await isInScope(alice.user.id, 'https://owned.example.com/', { chatId: progChat }), false);

  const ownChat = await mkChat(alice);
  await bindHuntScope(alice.user.id, ownChat, { kind: 'owned', hosts: ['owned.example.com'], includeSubdomains: true });
  assert.equal(await isInScope(alice.user.id, 'https://owned.example.com/', { chatId: ownChat }), true);
  assert.equal(await isInScope(alice.user.id, 'https://api.owned.example.com/', { chatId: ownChat }), true, 'owned domain subdomains');
  assert.equal(await isInScope(alice.user.id, 'https://api.pub.example.com/', { chatId: ownChat }), false);
  assert.equal(await isInScope(alice.user.id, 'https://api.a.example.com/', { chatId: ownChat }), false);
});

test('legacy defaults: single-source implicit bind; no chat never authorises', async () => {
  const bob = await signup('Cycle13 Bob');
  await addOwnedAsset(bob.user.id, { identifier: '127.0.0.1' });
  const chat = await mkChat(bob);
  const legacy = await resolveScope(bob.user.id, { chatId: chat });
  assert.equal(legacy.binding.kind, 'owned');
  assert.equal(legacy.binding.implicit, true);
  assert.equal(await isInScope(bob.user.id, 'http://127.0.0.1:9999/x', { chatId: chat }), true);
  // Account inventory exists without a chat but authorises nothing.
  const inventory = await resolveScope(bob.user.id, {});
  assert.ok(inventory.assets.length >= 1);
  assert.equal(inventory.binding.authorization, false);
  assert.equal(await isInScope(bob.user.id, 'http://127.0.0.1/x', {}), false);
});

// ------------------------------------------------------------ method deny
test('method-scoped deny binds differential/blind/retest/sandbox paths', async () => {
  const carol = await signup('Cycle13 Carol');
  const chat = await mkChat(carol);
  await saveHuntScope(carol.user.id, chat, {
    platform: 'hackerone', handle: 'm', name: 'MethodProg', url: 'https://hackerone.com/m',
    inScope: [{ identifier: '127.0.0.1', assetType: 'url' }],
    outOfScope: [{ identifier: '127.0.0.1', assetType: 'url', methods: ['POST'] }],
    rules: '',
  });
  assert.equal(await isInScope(carol.user.id, 'http://127.0.0.1/x', { chatId: chat, method: 'GET' }), true);
  assert.equal(await isInScope(carol.user.id, 'http://127.0.0.1/x', { chatId: chat, method: 'POST' }), false);

  // Differential with NO caller-supplied scope check: default must carry POST.
  const { runDifferential } = await import('../src/services/differential.js');
  let transportCalls = 0;
  await assert.rejects(
    runDifferential(carol.user.id, chat, {
      request: { method: 'POST', url: 'http://127.0.0.1/x', headers: {}, body: 'a=1' },
      actors: [{ label: 'unauth' }, { label: 'A' }],
      recordGraph: false,
      transport: async () => { transportCalls += 1; return { status: 200, headers: {}, body: 'ok' }; },
    }),
    /not in scope/i,
  );
  assert.equal(transportCalls, 0, 'denied differential never sent');

  // Retest default path likewise.
  const { performRetest } = await import('../src/services/evidence.js');
  await assert.rejects(
    performRetest(carol.user.id, chat, { request: { method: 'POST', url: 'http://127.0.0.1/x' }, capture: false }),
    /not in scope/i,
  );

  // Sandbox: curl -X POST is checked as POST; plain curl as GET.
  assert.equal(sandboxMethod('curl', ['-X', 'POST', 'http://127.0.0.1/x']), 'POST');
  assert.equal(sandboxMethod('curl', ['-d', 'a=1', 'http://127.0.0.1/x']), 'POST');
  assert.equal(sandboxMethod('curl', ['http://127.0.0.1/x']), 'GET');
  assert.deepEqual(extractTargetArgs(['-u', 'https://api.example.com/FUZZ', '--url=https://b.example.com/x']),
    ['https://api.example.com/FUZZ', 'https://b.example.com/x']);
  const { assertSandboxScope } = await import('../src/services/sandbox.js');
  await assert.rejects(assertSandboxScope(carol.user.id, ['-X', 'POST', 'http://127.0.0.1/x'], { chatId: chat, command: 'curl' }), /not in scope/i);
  await assertSandboxScope(carol.user.id, ['http://127.0.0.1/x'], { chatId: chat, command: 'curl' });

  // Redirect hop method: POST -> 303 -> GET is checked as GET (deny GET
  // on the hop target must bite even though the original verb was POST).
  const seenMethods = [];
  await assert.rejects(
    scopeCheckedFetch('https://api.example.com/start', {
      method: 'POST',
      body: 'a=1',
      assertScope: async (url, method) => {
        seenMethods.push(method);
        if (url.endsWith('/next') && method === 'GET') throw Object.assign(new Error('not in scope'), { code: 'forbidden' });
      },
      transport: async () => ({ status: 303, headers: { location: '/next' }, body: '' }),
    }),
    /not in scope/i,
  );
  assert.deepEqual(seenMethods, ['POST', 'GET']);
});

// ------------------------------------------------- redirect credential strip
test('redirects strip credentials cross-host and on downgrade, keep same-origin', async () => {
  const headers = { Authorization: 'Bearer vault-secret', Cookie: 'sid=1', 'X-Api-Key': 'k', 'X-Ok': 'keep' };
  assert.deepEqual(
    headersForRedirect(headers, 'https://a.example.com/x', 'https://a.example.com/y'),
    headers, 'same origin keeps auth (legit login redirect)',
  );
  assert.deepEqual(
    headersForRedirect(headers, 'https://a.example.com/x', 'https://b.example.com/y'),
    { 'X-Ok': 'keep' }, 'cross-host strips',
  );
  assert.deepEqual(
    headersForRedirect(headers, 'https://a.example.com/x', 'https://sub.a.example.com/y'),
    { 'X-Ok': 'keep' }, 'subdomain change strips',
  );
  assert.deepEqual(
    headersForRedirect(headers, 'https://a.example.com/x', 'http://a.example.com/y'),
    { 'X-Ok': 'keep' }, 'downgrade strips',
  );
  assert.deepEqual(
    headersForRedirect(headers, 'http://a.example.com/x', 'https://a.example.com/y'),
    headers, 'upgrade keeps',
  );

  // End to end through safeFetch: host A redirects to host B (127.0.0.2),
  // B must not see the Authorization header; same-host redirect keeps it.
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ host: req.headers.host, url: req.url, auth: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null });
    if (req.url === '/cross') {
      res.writeHead(302, { location: `http://localhost:${server.address().port}/landing` });
      return res.end();
    }
    if (req.url === '/same') {
      res.writeHead(302, { location: '/landing' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('landed');
  });
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  try {
    await safeFetch(`http://127.0.0.1:${port}/cross`, { headers: { Authorization: 'Bearer vault-secret', Cookie: 'sid=1' } });
    const crossLanding = seen.find((x) => x.url === '/landing');
    assert.equal(crossLanding.auth, null, 'vault auth never forwarded cross-host');
    assert.equal(crossLanding.cookie, null);
    seen.length = 0;
    await safeFetch(`http://127.0.0.1:${port}/same`, { headers: { Authorization: 'Bearer vault-secret' } });
    assert.equal(seen.find((x) => x.url === '/landing').auth, 'Bearer vault-secret', 'same-host redirect keeps auth');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ------------------------------------------------------------- vault binding
test('vault secrets are exact-host bound', async () => {
  const { createVaultRequest, fulfilVaultRequest, resolveVaultRef } = await import('../src/services/agentCore.js');
  const dave = await signup('Cycle13 Dave');
  const chat = await mkChat(dave);
  const req = await createVaultRequest(dave.user.id, { chatId: chat, label: 'login', allowedHosts: ['app.example.com', '*.api.example.com'], fields: ['token'] });
  await fulfilVaultRequest(dave.user.id, req.id, { token: 'vault-value-123' });
  const ref = `vault:${req.id}`;
  assert.equal(await resolveVaultRef(dave.user.id, ref, 'app.example.com'), 'vault-value-123');
  assert.equal(await resolveVaultRef(dave.user.id, ref, 'v1.api.example.com'), 'vault-value-123');
  await assert.rejects(resolveVaultRef(dave.user.id, ref, 'sub.app.example.com'), /may not be used/);
  await assert.rejects(resolveVaultRef(dave.user.id, ref, 'api.example.com'), /may not be used/, 'wildcard != apex');
  await assert.rejects(resolveVaultRef(dave.user.id, ref, 'evil.com'), /may not be used/);
  await assert.rejects(resolveVaultRef(dave.user.id, ref, null), /may not be used/, 'no host = no resolution');
});

// --------------------------------------------------------------- redaction
test('deep redaction: nested headers, query, JSON/form bodies', async () => {
  const redacted = redactForLog({
    url: 'https://api.example.com/cb?token=query-secret&ok=1',
    headers: { Authorization: 'Bearer header-secret', 'X-Api-Key': 'key-secret', Cookie: 'sid=cookie-secret', 'X-Ok': 'fine' },
    actors: [{ label: 'A', headers: { cookie: 'sid=nested-secret' } }],
    body: '{"user":"a","password":"body-secret"}',
    form: 'user=a&password=form-secret&x=1',
    vaultRef: 'vault:abc123',
  });
  const text = JSON.stringify(redacted);
  for (const secret of ['query-secret', 'header-secret', 'key-secret', 'cookie-secret', 'nested-secret', 'body-secret', 'form-secret', 'vault:abc123']) {
    assert.ok(!text.includes(secret), `${secret} redacted`);
  }
  assert.ok(text.includes('fine') && text.includes('ok=1'), 'non-secret content preserved');

  // logToolCall persists only the redacted form.
  const erin = await signup('Cycle13 Erin');
  await logToolCall(erin.user.id, {
    chatId: 'chat-x', tool: 'http_fetch', ok: true, ms: 1,
    args: { url: 'https://api.example.com/?api_key=log-secret', headers: { Authorization: 'Bearer log-secret-2' }, body: 'password=log-secret-3' },
  });
  const activity = await listActivity(erin.user.id, { limit: 5 });
  const logged = JSON.stringify(activity);
  assert.ok(!logged.includes('log-secret'), 'audit log carries no credential');
});

test('http_fetch echo redacts request + response credentials end to end', async () => {
  const frank = await signup('Cycle13 Frank');
  await addOwnedAsset(frank.user.id, { identifier: '127.0.0.1' });
  const chat = await mkChat(frank);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=response-secret; Secure; HttpOnly' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const ctx = { userId: frank.user.id, chatId: chat, job: null };
    const res = await runTool(ctx, buildTools(ctx), {
      id: 'tc1', name: 'http_fetch',
      arguments: JSON.stringify({
        url: `http://127.0.0.1:${server.address().port}/echo?token=query-secret`,
        method: 'POST',
        headers: { Authorization: 'Bearer echo-secret', 'X-Api-Key': 'echo-key', Cookie: 'sid=echo-cookie' },
        body: '{"password":"echo-body-secret"}',
      }),
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const text = JSON.stringify(res);
    for (const secret of ['query-secret', 'echo-secret', 'echo-key', 'echo-cookie', 'echo-body-secret', 'response-secret']) {
      assert.ok(!text.includes(secret), `${secret} not echoed`);
    }
    assert.match(res.headers['set-cookie'], /sid=\[redacted\]; Secure; HttpOnly/, 'cookie flags still visible');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// --------------------------------------------------------------------- SSRF
test('SSRF ranges: complete v4/v6 special space, public v6 allowed', () => {
  const blocked = [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.0.2.1', '192.168.1.1', '198.18.0.1',
    '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::127.0.0.1',
    '64:ff9b::a9fe:a9fe', '64:ff9b:1::1', '100::1', '2001:db8::1', 'fc00::1', 'fd12::1',
    'fe80::1', 'febf::1', 'ff02::1', '2002:7f00:1::1',
  ];
  for (const ip of blocked) assert.equal(isBlockedIp(ip), true, `${ip} blocked`);
  const allowed = ['8.8.8.8', '1.1.1.1', '100.63.255.255', '100.128.0.1', '172.32.0.1', '192.0.1.1', '198.17.0.1', '223.255.255.255', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808'];
  for (const ip of allowed) assert.equal(isBlockedIp(ip), false, `${ip} allowed`);
});

test('DNS: any private answer refuses; pinned lookup never re-resolves', async () => {
  // Mixed public+private answer = rebinding attempt, refused outright.
  setScopeDnsLookup(async () => [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }]);
  await assert.rejects(resolvePublicAddresses('mixed.example.com'), /internal/);
  setScopeDnsLookup(async () => [{ address: 'fd00::1', family: 6 }]);
  await assert.rejects(resolvePublicAddresses('ula.example.com'), /internal/);
  // Public answer validates and pins: the lookup handed to the socket
  // returns only the validated set, however DNS changes afterwards.
  let calls = 0;
  setScopeDnsLookup(async () => {
    calls += 1;
    return calls === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }];
  });
  const addresses = await resolvePublicAddresses('rebind.example.com');
  const lookup = createPinnedLookup(addresses);
  const pinned = await new Promise((resolve, reject) => lookup('rebind.example.com', { all: true }, (err, list) => (err ? reject(err) : resolve(list))));
  assert.deepEqual(pinned, [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(calls, 1, 'DNS asked once; connection pinned to validated answer');
  setScopeDnsLookup(null);
  await assert.rejects(resolvePublicAddresses('localhost'), /internal/);
  await assert.rejects(resolvePublicAddresses('169.254.169.254'), /internal/);
});

test('oversized streamed body is aborted at the cap with an honest error', async () => {
  let serverSawClose = false;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' }); // no content-length: chunked stream
    const chunk = Buffer.alloc(64 * 1024, 'x');
    let sent = 0;
    const timer = setInterval(() => {
      sent += chunk.length;
      if (sent > 9 * 1024 * 1024) { clearInterval(timer); res.end(); return; }
      res.write(chunk);
    }, 5);
    res.on('close', () => { serverSawClose = true; clearInterval(timer); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(
      safeFetch(`http://127.0.0.1:${server.address().port}/big`, { maxBytes: 128 * 1024, timeoutMs: 10000 }),
      /too large \(over the 131072-byte cap\)/,
    );
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(serverSawClose, true, 'stream aborted, not buffered whole');
    // A legit response under the cap still works.
    const ok = await safeFetch(`http://127.0.0.1:${server.address().port}/big`, { maxBytes: 16 * 1024 * 1024, timeoutMs: 10000 });
    assert.ok(ok.body.length > 8 * 1024 * 1024);
  } finally {
    await new Promise((r) => server.close(r));
  }
});


test('safeFetch decompresses gzip under the cap; probe respects asset scheme', async () => {
  const zlib = await import('node:zlib');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
    res.end(zlib.gzipSync('hello gzip world'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await safeFetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(res.text(), 'hello gzip world');
  } finally {
    await new Promise((r) => server.close(r));
  }
  // Bare-host probe: https asset authorises https probe only, http skipped.
  const { httpProbe } = await import('../src/services/recon.js');
  const probed = [];
  const out = await httpProbe('api.example.com', {
    assertScope: async (url) => {
      probed.push(url);
      if (!url.startsWith('https://')) throw new Error('not in scope');
    },
  });
  assert.deepEqual(probed, ['https://api.example.com', 'http://api.example.com']);
  assert.match(out.results[1].error, /not in scope/);
});

test('get_program_scope bind:true binds the hunt via the tool surface', async () => {
  const chat = await mkChat(alice);
  const ctx = { userId: alice.user.id, chatId: chat, job: null };
  const res = await runTool(ctx, buildTools(ctx), {
    id: 'tc-bind', name: 'get_program_scope',
    arguments: JSON.stringify({ programId: String(progB._id), bind: true }),
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.bound, true);
  assert.equal(await isInScope(alice.user.id, 'https://api.b.example.com/', { chatId: chat }), true);
  assert.equal(await isInScope(alice.user.id, 'https://api.a.example.com/', { chatId: chat }), false);
  assert.equal(await isInScope(alice.user.id, 'https://owned.example.com/', { chatId: chat }), false);
});

test('teardown', async () => {
  setScopeDnsLookup(null);
  await t.teardown();
});
