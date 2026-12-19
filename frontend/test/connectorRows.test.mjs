import assert from 'node:assert/strict';
import test from 'node:test';
import { connectorRows, usableConnectorId, withConnector, withDisconnected } from '../src/features/settings/connectorRows.js';

const github = {
  id: 'github', name: 'GitHub', category: 'Developer', kind: 'oauth',
  availability: 'available', description: 'Read repositories.', status: 'connected', account: 'bhavesh',
};

test('a real connectors payload passes through', () => {
  const rows = connectorRows([github, { ...github, id: 'hackerone', name: 'HackerOne', kind: 'armory', status: 'disconnected', account: null }]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'GitHub');
  assert.equal(rows[0].status, 'connected');
  assert.equal(rows[0].account, 'bhavesh');
  assert.equal(rows[0].canAct, true);
  assert.equal(rows[1].canAct, true);
});

test('junk list and rows render inert, never throw', () => {
  for (const data of [null, undefined, 'x', 5, {}, { items: [github] }]) {
    assert.deepEqual(connectorRows(data), []);
  }
  const rows = connectorRows([
    null, 'x', [], 42,
    { id: '../admin', name: { text: 'hi' }, category: [], description: {}, account: { a: 1 }, kind: 'oauth', availability: 'available', status: 'connected' },
    { id: 'GitHub', name: 'Uppercase id', kind: 'oauth', availability: 'available' },
    { id: 'slack', name: 'Slack', kind: 'evil', availability: 'available', status: 'CONNECTED' },
    { id: 'notion', name: 'Notion', kind: 'oauth', availability: 'yes', status: true },
    github,
    { ...github, name: 'Duplicate GitHub' },
  ]);
  assert.equal(rows.length, 9); // duplicate id dropped
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  for (const row of rows) {
    assert.equal(typeof row.name, 'string');
    assert.equal(typeof row.category, 'string');
    assert.equal(typeof row.description, 'string');
    assert.ok(row.account === null || typeof row.account === 'string');
  }
  assert.equal(rows[4].id, '');
  assert.equal(rows[4].canAct, false);
  assert.equal(rows[5].canAct, false);
  assert.equal(rows[6].canAct, false); // unknown kind
  assert.equal(rows[6].status, 'disconnected'); // junk never reads connected
  assert.equal(rows[7].availability, 'coming_soon');
  assert.equal(rows[7].canAct, false);
  assert.equal(rows[8].name, 'GitHub'); // first duplicate wins
});

test('text caps and id shape', () => {
  assert.equal(connectorRows([{ ...github, name: 'x'.repeat(100000) }])[0].name.length, 80);
  assert.equal(connectorRows([{ ...github, account: 'x'.repeat(100000) }])[0].account.length, 200);
  assert.equal(connectorRows(Array.from({ length: 5000 }, (_, i) => ({ ...github, id: `c${i}` }))).length, 100);
  assert.equal(usableConnectorId('google_calendar'), 'google_calendar');
  for (const junk of ['../admin', 'a/b', 'a b', '', 'a'.repeat(65), 5, null, {}]) {
    assert.equal(usableConnectorId(junk), '');
  }
});

test('folds survive junk state', () => {
  assert.deepEqual(withConnector(null, github), []);
  assert.deepEqual(withConnector('junk', github), []);
  assert.deepEqual(withConnector([github], { id: '../admin' }), [github]);
  assert.deepEqual(withConnector([null, github], { ...github, status: 'disconnected' })[1].status, 'disconnected');
  assert.deepEqual(withDisconnected(null, 'github'), []);
  assert.deepEqual(withDisconnected([null, github], 'github'), [null, { ...github, status: 'disconnected', account: null }]);
  assert.deepEqual(withDisconnected([github], '../admin'), [github]);
});

test('3000-trial junk fuzz: rows stay renderable, actions stay safe', () => {
  const junk = [null, undefined, 0, 1, NaN, 'x', 'github', 'available', 'connected', 'oauth', true, false, {}, [], github, -1, Infinity];
  let seed = 7;
  const pick = () => junk[(seed = (seed * 1103515245 + 12345) % 2147483648) % junk.length];
  for (let i = 0; i < 3000; i += 1) {
    const data = Array.from({ length: 3 }, () => ({
      id: pick(), name: pick(), category: pick(), kind: pick(),
      availability: pick(), description: pick(), status: pick(), account: pick(),
    }));
    for (const row of connectorRows(data)) {
      assert.equal(typeof row.name, 'string');
      assert.ok(row.id === '' || /^[a-z][a-z0-9_]{0,63}$/.test(row.id));
      if (row.canAct) {
        assert.ok(row.id && ['armory', 'oauth'].includes(row.kind) && row.availability === 'available');
      }
      assert.ok(['connected', 'disconnected'].includes(row.status));
    }
    withConnector(data, pick());
    withDisconnected(data, pick());
  }
});
