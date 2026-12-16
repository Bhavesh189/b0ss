/**
 * /v1/findings: list filters, CVSS endpoint, addNode CVSS storage,
 * per-user isolation. Mock LLM + mock platforms; no real AI or platform calls.
 *
 * On the old code path (no findings route) every HTTP test here 404s.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, teardown } = t;
const warroom = await import('../src/services/warroom.js');

let alice;
let bob;
let chatId;

test('setup accounts and findings', async () => {
  alice = await signup('Alice Findings');
  bob = await signup('Bob Findings');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'hunt example.com' });
  chatId = chat.body.id;

  // Two findings for Alice (one with a CVSS vector), one asset node.
  await warroom.addNode(alice.user.id, { type: 'finding', label: 'SQL injection in login', severity: 'critical', target: 'example.com', evidence: 'OR 1=1 returns rows', cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }, { chatId });
  await warroom.addNode(alice.user.id, { type: 'finding', label: 'Missing security headers', severity: 'low', target: 'example.com', evidence: 'No CSP header' }, { chatId });
  await warroom.addNode(alice.user.id, { type: 'finding', label: 'Open redirect on logout', severity: 'medium', target: 'other.example.org', evidence: '?next=evil.com', cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N' }, { chatId });
  await warroom.addNode(alice.user.id, { type: 'asset', label: 'api.example.com' }, { chatId });
  await warroom.addNode(bob.user.id, { type: 'finding', label: "Bob's finding", severity: 'high', target: 'bob.example.com', evidence: 'not yours' });
});

test('list: findings only, newest first, with CVSS fields', async () => {
  const res = await request.get('/v1/findings').set(auth(alice.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.items.length, 3);
  assert.ok(!res.body.items.some((f) => f.type === 'asset'), 'assets are not findings');
  const sqli = res.body.items.find((f) => f.label === 'SQL injection in login');
  assert.equal(sqli.severity, 'critical');
  assert.equal(sqli.cvssVector, 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H');
  assert.equal(sqli.cvssScore, 9.8);
  assert.equal(sqli.cvssSeverity, 'critical');
  assert.equal(sqli.evidence, 'OR 1=1 returns rows');
  assert.equal(sqli.target, 'example.com');
  assert.equal(sqli.chatId, chatId);
  assert.equal(sqli.status, 'suspected');
  assert.deepEqual(sqli.fileIds, []);
  assert.ok(sqli.createdAt && sqli.updatedAt);
  const headers = res.body.items.find((f) => f.label === 'Missing security headers');
  assert.equal(headers.cvssVector, null);
  assert.equal(headers.cvssScore, null);
  assert.equal(headers.cvssSeverity, null);
  // Newest first.
  const times = res.body.items.map((f) => f.createdAt);
  assert.deepEqual(times, [...times].sort().reverse());
});

test('list: severity, target and chatId filters; limit', async () => {
  const bySeverity = await request.get('/v1/findings?severity=critical').set(auth(alice.token));
  assert.equal(bySeverity.body.items.length, 1);
  assert.equal(bySeverity.body.items[0].label, 'SQL injection in login');

  // Targets are stored as root domains (see warroom.rootTarget).
  const byTarget = await request.get('/v1/findings?target=example.org').set(auth(alice.token));
  assert.equal(byTarget.body.items.length, 1);
  assert.equal(byTarget.body.items[0].label, 'Open redirect on logout');

  const byChat = await request.get(`/v1/findings?chatId=${chatId}`).set(auth(alice.token));
  assert.equal(byChat.body.items.length, 3);

  const limited = await request.get('/v1/findings?limit=2').set(auth(alice.token));
  assert.equal(limited.body.items.length, 2);
  assert.ok(limited.body.nextCursor, 'a second page exists');

  const badSeverity = await request.get('/v1/findings?severity=extreme').set(auth(alice.token));
  assert.equal(badSeverity.status, 400);
});

test('list: per-user isolation', async () => {
  const mine = await request.get('/v1/findings').set(auth(bob.token));
  assert.equal(mine.body.items.length, 1);
  assert.equal(mine.body.items[0].label, "Bob's finding");
  // Alice never sees Bob's finding, even filtered by its target.
  const cross = await request.get('/v1/findings?target=bob.example.com').set(auth(alice.token));
  assert.equal(cross.body.items.length, 0);
});

test('list: unauthenticated is rejected', async () => {
  assert.equal((await request.get('/v1/findings')).status, 401);
  assert.equal((await request.get('/v1/findings/cvss?vector=CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H')).status, 401);
});

test('cvss endpoint: valid vector scores, invalid vector is a 400', async () => {
  const ok = await request.get('/v1/findings/cvss?vector=CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H').set(auth(alice.token));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body, { vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H', score: 10, severity: 'critical' });

  const bare = await request.get('/v1/findings/cvss?vector=AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H').set(auth(alice.token));
  assert.equal(bare.status, 200);
  assert.equal(bare.body.score, 9.8);

  for (const bad of [
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H', // missing A
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:X', // bad value
    'CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', // wrong version
    'not-a-vector',
  ]) {
    const res = await request.get(`/v1/findings/cvss?vector=${encodeURIComponent(bad)}`).set(auth(alice.token));
    assert.equal(res.status, 400, bad);
    assert.equal(res.body.error.code, 'validation');
  }
  assert.equal((await request.get('/v1/findings/cvss').set(auth(alice.token))).status, 400);
});

test('addNode: CVSS is scored and stored on findings; invalid vector rejected; ignored on other types', async () => {
  const scored = await warroom.addNode(alice.user.id, { type: 'finding', label: 'Stored XSS in comments', severity: 'medium', target: 'example.com', cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N' }, { chatId });
  assert.equal(scored.created, true);
  assert.equal(scored.node.cvssScore, 6.1);
  assert.equal(scored.node.cvssSeverity, 'medium');
  assert.equal(scored.node.cvssVector, 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N');

  // The same finding re-added updates its CVSS (dedupe path).
  const updated = await warroom.addNode(alice.user.id, { type: 'finding', label: 'Stored XSS in comments', severity: 'medium', target: 'example.com', cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }, { chatId });
  assert.equal(updated.created, false);
  assert.equal(updated.node.cvssScore, 9.8);
  assert.equal(updated.node.cvssSeverity, 'critical');

  await assert.rejects(
    warroom.addNode(alice.user.id, { type: 'finding', label: 'Bad vector finding', target: 'example.com', cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:X' }, { chatId }),
    (e) => e.status === 400,
  );

  const asset = await warroom.addNode(alice.user.id, { type: 'asset', label: 'cdn.example.com', cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }, { chatId });
  assert.equal(asset.node.cvssVector, null);
  assert.equal(asset.node.cvssScore, null);
});

test('authz-matrix: per-user capped redacted rows + findings summary counts', async () => {
  const { withHuntGraph } = await import('../src/services/huntGraph.js');
  const { upsertResourceIn, recordObservationIn, registerActorIn } = await import('../src/services/authzMatrix.js');
  await withHuntGraph(alice.user.id, chatId, (graph) => {
    registerActorIn(graph, { label: 'A', vaultRef: 'vault:alice-secret-ref' });
    const resource = upsertResourceIn(graph, {
      url: 'https://api.example.com/users/987654/profile', method: 'GET',
      ownerActor: 'A', sensitivity: 'private', source: 'test',
    });
    recordObservationIn(graph, resource.key, 'A', { status: 200, dataClass: 'owner', bodyLength: 30 });
    recordObservationIn(graph, resource.key, 'B', { status: 200, dataClass: 'owner', dataSameAsOwner: true, bodyLength: 30 });
    recordObservationIn(graph, resource.key, 'unauth', { status: 401, dataClass: 'error', bodyLength: 10 });
  });
  const res = await request.get(`/v1/authz-matrix?chatId=${chatId}`).set(auth(alice.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.summary.leak, 1);
  assert.equal(res.body.rows.length, 1);
  assert.equal(res.body.rows[0].pathTemplate, '/users/{id}/profile');
  const serialized = JSON.stringify(res.body);
  assert.ok(!serialized.includes('987654'), 'raw object id never rendered');
  assert.ok(!serialized.includes('vault:alice-secret-ref'), 'vaultRef never rendered');
  // Per-user isolation: Bob sees an empty matrix for Alice's chatId.
  const bobRes = await request.get(`/v1/authz-matrix?chatId=${chatId}`).set(auth(bob.token));
  assert.equal(bobRes.status, 200);
  assert.equal(bobRes.body.rows.length, 0);
  assert.equal((await request.get(`/v1/authz-matrix?chatId=${chatId}`)).status, 401);
  assert.equal((await request.get('/v1/authz-matrix').set(auth(alice.token))).status, 400);
  // Findings summary carries authz counts for the hunt.
  const list = await request.get(`/v1/findings?chatId=${chatId}`).set(auth(alice.token));
  assert.equal(list.body.summary.authz.leak, 1);
  assert.equal(list.body.summary.authz.resources, 1);
});

test('teardown', async () => {
  await teardown();
});
