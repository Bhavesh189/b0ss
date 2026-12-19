import assert from 'node:assert/strict';
import test from 'node:test';
import { grantRow, grantRows, permissionToggles, withToggle, withoutGrant } from '../src/features/settings/permissionRows.js';

const DEFS = [
  { id: 'requireApproval', defaultValue: true },
  { id: 'autoRunHunts', defaultValue: false },
  { id: 'activeScanning', defaultValue: false },
  { id: 'useConnectors', defaultValue: true },
  { id: 'sendEmails', defaultValue: false },
];
const good = { id: 'a'.repeat(24), label: 'GitHub read access', connectorId: 'github', grantedAt: '2026-12-01T10:00:00.000Z' };

test('a real permissions payload passes through', () => {
  const data = { toggles: { requireApproval: false, autoRunHunts: true }, grants: [good] };
  assert.deepEqual(permissionToggles(data, DEFS), [
    { id: 'requireApproval', checked: false },
    { id: 'autoRunHunts', checked: true },
    { id: 'activeScanning', checked: false },
    { id: 'useConnectors', checked: true },
    { id: 'sendEmails', checked: false },
  ]);
  const rows = grantRows(data);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, good.id);
  assert.equal(rows[0].label, 'GitHub read access');
  assert.equal(rows[0].date, good.grantedAt);
});

test('junk toggle values read as the safe default, never as permission', () => {
  for (const junk of ['false', 'true', 1, 0, {}, [], null, undefined, NaN]) {
    const toggles = Object.fromEntries(DEFS.map((d) => [d.id, junk]));
    assert.deepEqual(
      permissionToggles({ toggles }, DEFS).map((t) => t.checked),
      DEFS.map((d) => d.defaultValue),
      `junk ${String(junk)}`,
    );
  }
  for (const data of [null, undefined, 'x', 5, [], {}, { toggles: 'x' }, { toggles: [] }, { toggles: null }]) {
    assert.deepEqual(permissionToggles(data, DEFS).map((t) => t.checked), DEFS.map((d) => d.defaultValue));
  }
  // Unknown payload ids never invent a toggle; junk definitions are skipped.
  assert.equal(permissionToggles({ toggles: { evil: true } }, DEFS).length, DEFS.length);
  assert.deepEqual(permissionToggles({}, [null, 'x', {}, { id: 5 }, DEFS[0]]), [{ id: 'requireApproval', checked: true }]);
  assert.deepEqual(permissionToggles({}, null), []);
});

test('junk grants render as empty/coerced rows, never throw', () => {
  for (const data of [null, undefined, 'x', 5, [], {}, { grants: 'abc' }, { grants: { 0: good } }, { grants: null }]) {
    assert.deepEqual(grantRows(data), []);
  }
  const rows = grantRows({
    grants: [
      null, 'x', [], 42,
      { id: good.id, label: { text: 'hi' }, grantedAt: { y: 1 } },
      { id: 'A'.repeat(24), label: 'uppercase id' },
      { id: '../admin', label: 'path id' },
      { id: 123, label: 42 },
      { label: 'no id at all', grantedAt: 'not-a-date' },
      good,
      { ...good }, // duplicate id
    ],
  });
  assert.equal(rows.length, 11);
  for (const row of rows) {
    assert.equal(typeof row.label, 'string');
    assert.equal(typeof row.key, 'string');
  }
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  assert.equal(rows[4].label, '');
  assert.equal(rows[4].id, good.id);
  assert.equal(rows[4].date, null);
  assert.equal(rows[5].id, ''); // revoke route only accepts lowercase hex
  assert.equal(rows[6].id, '');
  assert.equal(rows[7].id, '');
  assert.equal(rows[7].label, '');
  assert.equal(rows[8].id, '');
  assert.equal(rows[8].date, null);
  assert.equal(rows[9].id, good.id);
  assert.notEqual(rows[9].key, rows[10].key);
});

test('label caps, whitespace trims, junk dates read as no date', () => {
  assert.equal(grantRow({ id: good.id, label: 'x'.repeat(100000) }).label.length, 200);
  assert.equal(grantRow({ id: good.id, label: '  GitHub  ' }).label, 'GitHub');
  assert.equal(grantRow({ id: good.id, label: 'x', grantedAt: '2026-13-40T99:99:99Z' }).date, null);
  assert.equal(grantRow({ id: good.id, label: 'x', grantedAt: 1767225600000 }).date, null);
  assert.equal(grantRows({ grants: Array.from({ length: 5000 }, () => good) }).length, 200);
});

test('folds survive junk state and keep the rest of the payload', () => {
  assert.deepEqual(withToggle(null, 'autoRunHunts', true), { toggles: { autoRunHunts: true } });
  assert.deepEqual(withToggle({ toggles: 'junk', grants: [good] }, 'sendEmails', true), {
    toggles: { sendEmails: true },
    grants: [good],
  });
  assert.deepEqual(withToggle({ toggles: { autoRunHunts: true } }, 'autoRunHunts', 'yes'), { toggles: { autoRunHunts: true } });
  assert.deepEqual(withoutGrant(null, good.id), { grants: [] });
  assert.deepEqual(withoutGrant({ grants: 'junk' }, good.id), { grants: [] });
  assert.deepEqual(withoutGrant({ toggles: {}, grants: [null, good, { id: 'b'.repeat(24) }] }, good.id), {
    toggles: {},
    grants: [null, { id: 'b'.repeat(24) }],
  });
});

test('3000-trial junk fuzz: toggles stay boolean, rows stay renderable', () => {
  const junk = [null, undefined, 0, 1, NaN, 'x', 'false', true, false, {}, [], { id: good.id }, [good], good, -1, Infinity];
  let seed = 42;
  const pick = () => junk[(seed = (seed * 1103515245 + 12345) % 2147483648) % junk.length];
  for (let i = 0; i < 3000; i += 1) {
    const data = { toggles: Object.fromEntries(DEFS.map((d) => [d.id, pick()])), grants: [pick(), pick(), pick()] };
    for (const toggle of permissionToggles(data, DEFS)) assert.equal(typeof toggle.checked, 'boolean');
    for (const row of grantRows(data)) {
      assert.equal(typeof row.label, 'string');
      assert.ok(row.id === '' || /^[a-f0-9]{24}$/.test(row.id));
      assert.ok(row.date === null || typeof row.date === 'string');
    }
    withToggle(data, pick(), pick());
    withoutGrant(data, pick());
  }
});
