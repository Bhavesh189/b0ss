/*
  Armory over a junk payload: the platform grid, program/report lists,
  scope modal and connect form rendered API fields straight to React,
  so a null row threw, an object name/title/handle crashed the screen,
  junk status/state/severity became made-up CSS classes and i18n keys,
  non-array credentialFields/scopes threw on .map/.every, duplicate or
  missing ids reused another row, and a junk id still fired connect /
  test / unlink / login / scope calls at the API. Row builders must
  coerce everything to renderable values with unique ids; enums
  whitelisted; dates only real ISO; actions only on a real first-seen
  safe-segment id.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  platformRow, platformRows, linkedPlatforms, replacePlatform, markPlatformUnlinked,
  credentialFieldRows, programRows, reportRows, scopeRows, severityLevel, logoView,
} from '../src/features/armory/armoryRows.js';

const leavesOk = (v) => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(leavesOk);
  if (v && typeof v === 'object') return Object.values(v).every(leavesOk);
  return false;
};

test('armory lists: junk payload shapes render empty, never throw', () => {
  for (const junk of [null, undefined, 42, 'x', {}, { items: [] }]) {
    assert.deepEqual(platformRows(junk), []);
    assert.deepEqual(programRows(junk), []);
    assert.deepEqual(reportRows(junk), []);
    assert.deepEqual(scopeRows(junk), []);
    assert.deepEqual(linkedPlatforms(junk), []);
  }
  for (const rows of [platformRows([null, 7, 's', []]), programRows([null]), reportRows([null]), scopeRows([null])]) {
    assert.ok(leavesOk(rows), JSON.stringify(rows));
    assert.equal(rows[0].idUsable ?? false, false);
  }
  assert.equal(platformRow(null).status, 'disconnected');
  assert.equal(platformRow(null).availability, 'coming_soon');
});

test('armory platform: object fields coerced, enums whitelisted, junk urls dropped', () => {
  const row = platformRow({
    id: 'hackerone', name: { x: 1 }, description: ['d'], availability: 'yes',
    status: 'pwned', tokenUrl: 'javascript:alert(1)',
    account: { handle: { h: 1 } }, maskedKey: 42,
    lastSyncedAt: 'not-a-date', connectedAt: '2026-12-19T10:00:00Z',
    lastError: { message: { m: 1 } }, counts: { programs: '3', reports: -1 },
    login: { supported: 'yes', saved: 1, username: {}, agentLogin: 'soon' },
    credentialFields: 'token',
  });
  assert.equal(row.id, 'hackerone');
  assert.equal(row.idUsable, true);
  assert.equal(row.name, 'hackerone'); // falls back to the real id, never an object
  assert.equal(row.description, '');
  assert.equal(row.availability, 'coming_soon');
  assert.equal(row.status, 'disconnected');
  assert.equal(row.tokenUrl, null);
  assert.equal(row.account, null);
  assert.equal(row.maskedKey, '42');
  assert.equal(row.lastSyncedAt, null);
  assert.equal(row.connectedAt, '2026-12-19T10:00:00Z');
  assert.equal(row.lastError, null);
  assert.deepEqual(row.counts, { programs: 0, reports: 0 });
  assert.equal(row.login, null);
  assert.deepEqual(row.credentialFields, []);
});

test('armory platform: real linked platform keeps its shape', () => {
  const [row] = platformRows([{
    id: 'bugcrowd', name: 'Bugcrowd', description: 'Read engagements.',
    availability: 'available', status: 'connected',
    tokenUrl: 'https://bugcrowd.com/settings/api_credentials',
    credentialFields: [{ key: 'token', label: 'API token', type: 'secret', hint: 'username:secret' }],
    account: { handle: 'alex_r' }, maskedKey: '••••7f3a',
    lastSyncedAt: '2026-12-19T10:00:00Z', lastError: null,
    counts: { programs: 12, reports: 3 },
    login: { supported: true, saved: true, username: 'a•••', agentLogin: 'coming_soon' },
  }]);
  assert.equal(row.name, 'Bugcrowd');
  assert.equal(row.status, 'connected');
  assert.equal(row.tokenUrl, 'https://bugcrowd.com/settings/api_credentials');
  assert.deepEqual(row.credentialFields, [
    { key: 'token', label: 'API token', type: 'secret', hint: 'username:secret', placeholder: null },
  ]);
  assert.deepEqual(row.account, { handle: 'alex_r' });
  assert.deepEqual(row.counts, { programs: 12, reports: 3 });
  assert.deepEqual(row.login, { supported: true, saved: true, username: 'a•••', agentLogin: 'coming_soon' });
});

test('armory ids: duplicate/missing/unsafe ids get unique synthetic ids, actions unusable', () => {
  const rows = platformRows([
    { id: 'hackerone' }, { id: 'hackerone' }, {}, { id: '../../admin' }, { id: 42 }, { id: 'row-2' },
  ]);
  const keys = rows.map((r) => r.key);
  assert.equal(new Set(keys).size, keys.length, keys.join(','));
  assert.deepEqual(rows.map((r) => r.idUsable), [true, false, false, false, false, true]);
  // The synthetic id for row 2 must not shadow the real 'row-2' later.
  assert.notEqual(rows[2].id, 'row-2');
  assert.equal(rows[5].id, 'row-2');
});

test('armory linked: only available, linked, usable-id platforms browse', () => {
  const linked = linkedPlatforms([
    { id: 'hackerone', availability: 'available', status: 'connected' },
    { id: 'bugcrowd', availability: 'available', status: 'disconnected' },
    { id: 'intigriti', availability: 'coming_soon', status: 'connected' },
    { id: 'a/b', availability: 'available', status: 'connected' },
    null,
  ]);
  assert.deepEqual(linked.map((p) => p.id), ['hackerone']);
});

test('armory folds: junk cache or junk update never throws, never blanks the list', () => {
  const cache = [{ id: 'hackerone', status: 'disconnected' }, null, { id: 'bugcrowd' }];
  assert.deepEqual(replacePlatform(cache, { id: 'hackerone', status: 'connected' })[0].status, 'connected');
  assert.equal(replacePlatform(cache, null), cache);
  assert.equal(replacePlatform(cache, { id: {} }), cache);
  assert.equal(replacePlatform({ items: [] }, { id: 'hackerone' }).items.length, 0);
  assert.equal(replacePlatform(null, { id: 'hackerone' }), null);
  const unlinked = markPlatformUnlinked(
    [{ id: 'hackerone', status: 'connected', account: { handle: 'a' }, counts: { programs: 1 } }, null],
    'hackerone',
  );
  assert.equal(unlinked[0].status, 'disconnected');
  assert.equal(unlinked[0].account, null);
  assert.equal(unlinked[0].counts, null);
  assert.equal(markPlatformUnlinked(cache, { id: 'hackerone' }), cache);
  assert.equal(markPlatformUnlinked('junk', 'hackerone'), 'junk');
});

test('armory credential fields: junk/duplicate keys dropped, labels coerced', () => {
  const fields = credentialFieldRows([
    { key: 'username', label: 'API token identifier', type: 'text', placeholder: 'your-identifier' },
    { key: 'token', label: { x: 1 }, type: 'secret' },
    { key: 'token', label: 'dupe', type: 'secret' },
    { key: { bad: 1 }, label: 'junk' },
    { key: 'a b', label: 'junk' },
    { key: '__proto__', label: 'junk' },
    { key: 'constructor', label: 'junk' },
    null,
    { key: 'extra', type: 'password' },
  ]);
  assert.deepEqual(fields.map((f) => f.key), ['username', 'token', 'extra']);
  assert.equal(fields[1].label, 'token');
  assert.equal(fields[1].type, 'secret');
  assert.equal(fields[2].type, 'text'); // only 'secret' masks; junk type is plain text
  assert.deepEqual(credentialFieldRows('token'), []);
  assert.deepEqual(credentialFieldRows(null), []);
});

test('armory programs: junk state hides, junk url drops, counts coerced', () => {
  const [real, junk] = programRows([
    {
      id: 'prg_1', platform: 'hackerone', name: 'Acme Cloud', url: 'https://hackerone.com/acme',
      state: 'public', offersBounties: true, bountyRange: { min: 100, max: 15000, currency: 'USD' },
      scopeCounts: { inScope: 3, outOfScope: 1 }, updatedAt: '2026-12-19T10:00:00Z',
    },
    {
      id: '../etc', platform: { p: 1 }, name: { n: 1 }, url: 'http://evil.example',
      state: 'pwned', offersBounties: 'yes', bountyRange: { min: {}, max: [], currency: { c: 1 } },
      scopeCounts: 'many', updatedAt: 'yesterday',
    },
  ]);
  assert.equal(real.idUsable, true);
  assert.equal(real.state, 'public');
  assert.equal(real.url, 'https://hackerone.com/acme');
  assert.deepEqual(real.bountyRange, { min: 100, max: 15000, currency: 'USD' });
  assert.deepEqual(real.scopeCounts, { inScope: 3, outOfScope: 1 });
  assert.equal(junk.idUsable, false);
  assert.equal(junk.name, '');
  assert.equal(junk.platform, '');
  assert.equal(junk.url, null);
  assert.equal(junk.state, null);
  assert.equal(junk.offersBounties, false);
  assert.deepEqual(junk.bountyRange, { min: null, max: null, currency: '' });
  assert.deepEqual(junk.scopeCounts, { inScope: 0, outOfScope: 0 });
  assert.equal(junk.updatedAt, null);
});

test('armory reports + scopes: severity whitelisted, state null on junk, inScope strictly boolean', () => {
  const [report] = reportRows([{
    id: 'rep_1', platform: 'hackerone', programName: { p: 1 }, title: { t: 1 },
    state: 'constructor', severity: 'banana', updatedAt: '2026-13-45T99:99:99Z',
  }]);
  assert.equal(report.title, '');
  assert.equal(report.programName, '');
  assert.equal(report.state, null);
  assert.equal(report.severity, 'none');
  assert.equal(report.updatedAt, null);
  assert.equal(severityLevel('critical'), 'critical');
  assert.equal(severityLevel(undefined), 'none');
  assert.equal(severityLevel({}), 'none');

  const scopes = scopeRows([
    { id: 'sc_1', identifier: '*.acme.example', assetType: 'wildcard', inScope: true, eligibleForBounty: true, maxSeverity: 'critical', instruction: 'Prod only.' },
    { id: 'sc_1', identifier: { i: 1 }, assetType: {}, inScope: 'yes', eligibleForBounty: 1, maxSeverity: 'pwned', instruction: [] },
    null,
  ]);
  assert.equal(scopes[0].inScope, true);
  assert.equal(scopes[0].maxSeverity, 'critical');
  assert.equal(scopes[1].identifier, '');
  assert.equal(scopes[1].inScope, false); // junk truthy never reads as in scope
  assert.equal(scopes[1].eligibleForBounty, false);
  assert.equal(scopes[1].maxSeverity, 'none');
  assert.equal(new Set(scopes.map((s) => s.key)).size, 3);
});

test('armory logo: junk id/name never throws, never a made-up class', () => {
  assert.deepEqual(logoView({ id: 'hackerone', name: 'HackerOne' }), { monogram: 'h1', classId: 'hackerone' });
  assert.deepEqual(logoView({ id: 'a b', name: 'Acme' }), { monogram: 'ac', classId: null });
  assert.deepEqual(logoView(null), { monogram: '?', classId: null });
  assert.deepEqual(logoView({ id: {}, name: { x: 1 } }), { monogram: '?', classId: null });
  assert.deepEqual(logoView({ name: 'Bugcrowd' }), { monogram: 'bu', classId: null });
});

test('armory junk fuzz: 3000 trials, no throws, unique keys, enums always valid', () => {
  const junk = [null, undefined, 0, 42, NaN, Infinity, '', 'x', 'hackerone', 'connected', 'critical',
    '2026-12-19T10:00:00Z', 'https://example.com', 'javascript:x', '../etc', {}, { id: 'a' },
    [], ['a'], true, false, { toString: () => 'evil' }];
  let seed = 123456789;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = () => junk[Math.floor(rnd() * junk.length)];
  const row = () => ({
    id: pick(), name: pick(), title: pick(), platform: pick(), status: pick(),
    availability: pick(), state: pick(), severity: pick(), maxSeverity: pick(),
    url: pick(), tokenUrl: pick(), account: pick(), counts: pick(), login: pick(),
    lastError: pick(), credentialFields: pick(), bountyRange: pick(),
    scopeCounts: pick(), inScope: pick(), eligibleForBounty: pick(),
    identifier: pick(), assetType: pick(), instruction: pick(),
    programName: pick(), offersBounties: pick(), updatedAt: pick(), lastSyncedAt: pick(),
  });
  const STATUSES = ['connected', 'disconnected', 'syncing', 'error'];
  const SEVS = ['none', 'info', 'low', 'medium', 'high', 'critical'];
  for (let trial = 0; trial < 3000; trial++) {
    const data = Array.from({ length: Math.floor(rnd() * 8) }, () => (rnd() < 0.2 ? pick() : row()));
    for (const rows of [platformRows(data), programRows(data), reportRows(data), scopeRows(data)]) {
      assert.ok(leavesOk(rows));
      assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
      for (const r of rows) {
        if (r.idUsable) assert.match(r.id, /^[A-Za-z0-9_-]{1,80}$/);
        if ('status' in r) assert.ok(STATUSES.includes(r.status));
        if ('severity' in r) assert.ok(SEVS.includes(r.severity));
        if ('maxSeverity' in r) assert.ok(SEVS.includes(r.maxSeverity));
        if (r.url) assert.ok(r.url.startsWith('https://'));
        if (r.tokenUrl) assert.ok(r.tokenUrl.startsWith('https://'));
      }
    }
    assert.ok(leavesOk(linkedPlatforms(data)));
    assert.ok(leavesOk(credentialFieldRows(data)));
    logoView(row());
    severityLevel(pick());
  }
});
