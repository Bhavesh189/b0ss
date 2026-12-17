/**
 * Cycles O/P (2026-12-17 night):
 * O — side-effect GETs (/logout, /items/3/delete, ?action=delete,
 *     _method=DELETE, token confirm/verify) are state-changing, not
 *     browse-first navigation: gate blocks them, observation refuses
 *     them, stored links never invite following them.
 * P — running-state unknown (chatBusy storage error) must not read as
 *     idle in availableActions: apply-scope/recovery unavailable with
 *     an honest reason, pause does not claim "not running".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-cycle-opq-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  sideEffectGetReason, browseGateBlocksTool, ensureBrowseFirstIn,
  recordBrowseObservationIn,
} = await import('../src/services/huntBrowse.js');
const { emptyGraph } = await import('../src/services/huntGraph.js');
const { deriveAvailableActions } = await import('../src/services/huntActions.js');
const { supervisorStatus } = await import('../src/services/huntObservability.js');

test('O: side-effect GET classifier', () => {
  for (const url of [
    'https://shop.example.com/logout',
    'https://shop.example.com/sign-out',
    'https://shop.example.com/items/3/delete',
    'https://shop.example.com/account/delete-account',
    'https://shop.example.com/unsubscribe?token=abc',
    'https://shop.example.com/items/3?action=delete',
    'https://shop.example.com/items/3?_method=DELETE',
    'https://shop.example.com/confirm?token=abc',
    'https://shop.example.com/verify-email?code=123456',
    'https://shop.example.com/orders/9/cancel',
    '/logout',
  ]) assert.ok(sideEffectGetReason(url), url);
  for (const url of [
    'https://shop.example.com/',
    'https://shop.example.com/search?q=shoes',
    'https://shop.example.com/checkout',
    'https://shop.example.com/account/profile',
    'https://shop.example.com/payment/methods',
    'https://shop.example.com/verify',
    'https://shop.example.com/confirm',
    'https://shop.example.com/items/3',
    'https://shop.example.com/blog/how-to-delete-cookies-safely',
  ]) {
    // Note: the blog slug contains the token "delete" and IS flagged —
    // conservative by design (delayed until after browse-first).
    if (url.includes('blog')) assert.ok(sideEffectGetReason(url), url);
    else assert.equal(sideEffectGetReason(url), null, url);
  }
});

test('O: browse gate blocks side-effect GETs, passes read-only', () => {
  assert.equal(browseGateBlocksTool('http_fetch', { method: 'GET', url: 'https://x.example/logout' }), true);
  assert.equal(browseGateBlocksTool('http_fetch', { method: 'GET', url: 'https://x.example/items' }), false);
  assert.equal(browseGateBlocksTool('http_probe', { url: 'https://x.example/i/1?action=remove' }), true);
  assert.equal(browseGateBlocksTool('browser_open', { steps: [{ action: 'goto', url: 'https://x.example/delete/1' }] }), true);
  assert.equal(browseGateBlocksTool('browser_open', { steps: [{ action: 'goto', url: 'https://x.example/' }, { action: 'wait' }] }), false);
});

test('O: observation refuses side-effect GET; links exclude them', () => {
  const graph = emptyGraph('opq-chat');
  ensureBrowseFirstIn(graph, {
    targets: [{ identifier: 'https://shop.example.com', assetType: 'url' }], required: true,
  });
  assert.throws(
    () => recordBrowseObservationIn(graph, { url: 'https://shop.example.com/logout' }, { provenance: 'tool' }),
    /state-changing/,
  );
  const out = recordBrowseObservationIn(graph, {
    url: 'https://shop.example.com/account',
    links: ['/account/profile', '/logout', '/items/3/delete', '/orders'],
  }, { provenance: 'tool' });
  assert.equal(out.recorded, true);
  assert.ok(out.page.links.some((l) => l.includes('/account/profile')));
  assert.ok(!out.page.links.some((l) => /logout|delete/.test(l)), JSON.stringify(out.page.links));
});

test('P: unknown running state blocks idle-only actions honestly', () => {
  const actions = deriveAvailableActions({
    chatId: 'c1', running: false, runningUnknown: true,
    pendingScope: { kind: 'owned', hosts: ['x.example'] },
    quarantine: [{ id: 'graph' }],
  });
  const byId = Object.fromEntries(actions.map((a) => [a.id, a]));
  assert.equal(byId['apply-scope-next'].available, false);
  assert.match(byId['apply-scope-next'].reason, /could not be read/);
  assert.equal(byId.recovery.available, false);
  assert.match(byId.recovery.reason, /could not be read/);
  assert.equal(byId['pause-hunt'].available, false);
  assert.match(byId['pause-hunt'].reason, /could not be read/);
  // Known-idle still offers them.
  const idle = Object.fromEntries(deriveAvailableActions({
    chatId: 'c1', running: false,
    pendingScope: { kind: 'owned', hosts: ['x.example'] },
    quarantine: [{ id: 'graph' }],
  }).map((a) => [a.id, a]));
  assert.equal(idle['apply-scope-next'].available, true);
  assert.equal(idle.recovery.available, true);
});

test('P: supervisor status carries runningUnknown, never as idle claim', () => {
  const unknown = supervisorStatus({ plan: {}, running: false, runningUnknown: true });
  assert.equal(unknown.running, false);
  assert.equal(unknown.runningUnknown, true);
  const idle = supervisorStatus({ plan: {}, running: false });
  assert.equal(idle.runningUnknown, false);
  const running = supervisorStatus({ plan: {}, running: true, runningUnknown: true });
  assert.equal(running.runningUnknown, false);
});
