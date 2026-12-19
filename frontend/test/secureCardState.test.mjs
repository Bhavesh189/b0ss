import assert from 'node:assert/strict';
import test from 'node:test';
import { findPlatformDef, secureCardView, vaultFieldLabel, vaultFieldType, vaultValues } from '../src/features/cards/secureCardState.js';

const connect = {
  kind: 'connect', approvalId: 'apr_abc123', platform: 'bugcrowd', platformName: 'Bugcrowd',
  title: 'Connect Bugcrowd', description: 'Needed to read your programs.', status: 'pending',
};
const vault = {
  kind: 'vault', approvalId: 'apr_def456', vaultId: 'vlt_xyz789', title: 'Secret needed: Login for app.example.com',
  fields: ['username', 'password'], allowedHosts: ['app.example.com', '*.example.com'], status: 'pending',
};

test('real connect and vault cards pass through exact', () => {
  assert.deepEqual(secureCardView(connect), { ...connect, name: 'Bugcrowd' });
  assert.deepEqual(secureCardView(vault), { ...vault, label: 'Login for app.example.com' });
  // Thread rows carry the approval id as `id`, call cards as `approvalId`.
  assert.equal(secureCardView({ ...connect, approvalId: undefined, id: 'apr_thread1' }).approvalId, 'apr_thread1');
  assert.equal(secureCardView({ ...vault, status: 'approved' }).status, 'approved');
  assert.equal(secureCardView({ ...connect, status: 'denied' }).status, 'denied');
});

test('junk cards render nothing, junk fields never reach React or a route', () => {
  for (const card of [null, undefined, 'x', 5, [], {}, { kind: 'approval' }, { kind: { evil: 1 } }]) {
    assert.equal(secureCardView(card), null);
  }
  const view = secureCardView({
    kind: 'connect', approvalId: '../../admin/deny', platform: { id: 'bugcrowd' },
    platformName: { text: 'Bugcrowd' }, title: { text: 'Connect' }, description: ['x'], status: 'false',
  });
  assert.equal(view.approvalId, ''); // path-like id never reaches /approvals/:id/deny
  assert.equal(view.platform, '');
  assert.equal(view.name, 'the platform');
  assert.equal(view.title, '');
  assert.equal(view.description, '');
  assert.equal(view.status, 'pending'); // junk status never hides the card as done
});

test('vault junk: fields/hosts coerce to the backend write limits', () => {
  // A string `fields` used to crash fields.every; object fields crashed humanize.
  for (const fields of ['password', { 0: 'password' }, null, 5]) {
    assert.deepEqual(secureCardView({ ...vault, fields }).fields, ['value']);
  }
  const view = secureCardView({
    ...vault,
    vaultId: '../requests/other',
    title: 42,
    fields: ['username', { name: 'password' }, 'username', '  api_key  ', '', '__proto__', 'constructor', 'x'.repeat(5000)],
    allowedHosts: 'app.example.com',
  });
  assert.equal(view.vaultId, ''); // path-like id never reaches /vault/requests/:id/fulfil
  assert.equal(view.label, '');
  assert.deepEqual(view.fields.slice(0, 3), ['username', 'api_key', 'x'.repeat(50)]);
  assert.equal(view.fields.length, 3);
  assert.deepEqual(view.allowedHosts, []); // string hosts used to crash .join

  const hosts = secureCardView({
    ...vault,
    allowedHosts: ['APP.example.com', 'app.example.com', { host: 'x' }, 'https://evil.example/x', 'a b.com', '*.example.com', 'localhost'],
  });
  assert.deepEqual(hosts.allowedHosts, ['app.example.com', '*.example.com', 'localhost']);
});

test('caps: title, description, name, label, fields and hosts are bounded', () => {
  const view = secureCardView({
    ...connect, platformName: 'P'.repeat(5000), title: 'T'.repeat(5000), description: 'D'.repeat(5000),
  });
  assert.equal(view.name.length, 60);
  assert.equal(view.title.length, 300);
  assert.equal(view.description.length, 400);
  const many = secureCardView({
    ...vault,
    title: `Secret needed: ${'L'.repeat(5000)}`,
    fields: Array.from({ length: 500 }, (_, i) => `field_${i}`),
    allowedHosts: Array.from({ length: 500 }, (_, i) => `h${i}.example.com`),
  });
  assert.equal(many.label.length, 200);
  assert.equal(many.fields.length, 10);
  assert.equal(many.allowedHosts.length, 20);
});

test('platform lookup and vault payload survive junk', () => {
  const defs = [null, 'x', { id: 'hackerone' }, { id: 'bugcrowd', name: 'Bugcrowd' }];
  assert.equal(findPlatformDef(defs, 'bugcrowd').name, 'Bugcrowd');
  for (const junk of [null, undefined, 'x', {}, 5]) assert.equal(findPlatformDef(junk, 'bugcrowd'), null);
  assert.equal(findPlatformDef(defs, ''), null);
  assert.equal(findPlatformDef(defs, { id: 'bugcrowd' }), null);

  assert.equal(vaultFieldLabel('api_key'), 'Api key');
  assert.equal(vaultFieldLabel('userName'), 'User Name');
  assert.equal(vaultFieldLabel({ evil: 1 }), '');
  assert.equal(vaultFieldType('username'), 'text');
  assert.equal(vaultFieldType('password'), 'password');
  assert.equal(vaultFieldType(null), 'password');

  assert.deepEqual(vaultValues(['username', 'password'], { username: 'u', password: 'p', extra: 'no' }), { username: 'u', password: 'p' });
  assert.deepEqual(vaultValues('password', null), {});
  assert.deepEqual(vaultValues(['a'], { a: 42 }), { a: '42' });
  assert.deepEqual(vaultValues(['a'], {}), { a: '' });
});

test('junk fuzz: view is always renderable or null', () => {
  let seed = 123456789;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const junk = [null, undefined, 0, 1, true, 'x', '', [], {}, ['a'], { a: 1 }, '../x', 'a'.repeat(10000), NaN, Infinity];
  const pick = () => junk[Math.floor(rand() * junk.length)];
  for (let i = 0; i < 3000; i += 1) {
    const view = secureCardView({
      kind: rand() < 0.5 ? 'connect' : pick(), approvalId: pick(), id: pick(), vaultId: pick(),
      platform: pick(), platformName: pick(), title: pick(), description: pick(), status: pick(),
      fields: pick(), allowedHosts: pick(),
    });
    if (view === null) continue;
    assert.ok(['connect', 'vault'].includes(view.kind));
    assert.ok(['pending', 'approved', 'denied', 'superseded'].includes(view.status));
    assert.match(view.approvalId, /^[A-Za-z0-9_-]{0,80}$/);
    assert.ok(view.title.length <= 300);
    if (view.kind === 'connect') {
      assert.match(view.platform, /^[a-z][a-z0-9_-]{0,40}$|^$/);
      assert.ok(view.name.length > 0 && view.name.length <= 60);
      assert.ok(view.description.length <= 400);
    } else {
      assert.match(view.vaultId, /^[A-Za-z0-9_-]{0,80}$/);
      assert.ok(view.fields.length >= 1 && view.fields.length <= 10);
      assert.equal(new Set(view.fields).size, view.fields.length);
      for (const field of view.fields) assert.ok(field.length > 0 && field.length <= 50);
      assert.ok(view.allowedHosts.length <= 20);
      for (const host of view.allowedHosts) assert.match(host, /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/);
    }
  }
});
