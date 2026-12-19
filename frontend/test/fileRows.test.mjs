/*
  Library over a junk payload: LibraryPage/AllFilesView rendered API
  fields straight to React, so a null file row threw in grouping, an
  object name/label/crumb crashed React, a junk category became a made-up
  i18n key, a junk chatId built a broken /chat route, duplicate/missing
  ids reused another row, non-array items/breadcrumbs threw on .map, and
  a row without a usable id/path still fired download/delete at the API.
  Row builders must coerce everything to renderable values with unique
  keys; kind/category whitelisted; dates only real ISO.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fileRow, fileRows, groupFiles, prependFile, removeFile,
  workspaceRow, workspaceRows, crumbRows, countOrZero,
} from '../src/features/library/fileRows.js';

const leavesOk = (v) => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(leavesOk);
  if (v && typeof v === 'object') return Object.values(v).every(leavesOk);
  return false;
};

test('library files: junk payload shapes render empty, never throw', () => {
  for (const junk of [null, undefined, 42, 'x', {}, { length: 2 }, [null, 7, 's', []]]) {
    const rows = fileRows(junk);
    assert.ok(Array.isArray(rows));
    assert.ok(leavesOk(rows), JSON.stringify(rows));
    assert.ok(leavesOk(workspaceRows(junk)));
    assert.ok(leavesOk(crumbRows(junk)));
  }
  assert.deepEqual(fileRows(null), []);
  assert.equal(fileRow(null).kind, 'other');
  assert.equal(fileRow(null).id, '');
});

test('library files: object fields coerced, kind/category whitelisted', () => {
  const row = fileRow({
    id: 'f1', name: { evil: 1 }, kind: 'constructor', category: '__proto__',
    source: 'agent', size: 'big', updatedAt: 'tomorrow', previewable: 'yes',
  });
  assert.equal(row.name, '');
  assert.equal(row.kind, 'other');
  assert.equal(row.category, null);
  assert.equal(row.source, 'agent');
  assert.equal(row.size, null);
  assert.equal(row.updatedAt, null);
  assert.equal(row.previewable, false);
  const good = fileRow({
    id: 'f2', name: 'report.pdf', kind: 'pdf', category: 'report',
    source: 'upload', size: 2048, updatedAt: '2026-12-19T10:00:00.000Z', previewable: true,
  });
  assert.deepEqual(
    [good.name, good.kind, good.category, good.source, good.size, good.updatedAt, good.previewable],
    ['report.pdf', 'pdf', 'report', null, 2048, '2026-12-19T10:00:00.000Z', true],
  );
  assert.ok(leavesOk(row) && leavesOk(good));
});

test('library files: chatId must be a safe route segment', () => {
  assert.equal(fileRow({ chatId: 'chat_123-abc' }).chatId, 'chat_123-abc');
  for (const junk of ['../admin', 'a/b', 'a b', '', null, 42, {}, 'x'.repeat(200)]) {
    assert.equal(fileRow({ chatId: junk }).chatId, null, String(junk));
  }
});

test('library files: unique keys, capped list', () => {
  const rows = fileRows([{ id: 'a' }, { id: 'a' }, {}, { id: { x: 1 } }]);
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  assert.equal(rows[3].id, '');
  assert.equal(fileRows(Array.from({ length: 3000 }, () => ({}))).length, 2000);
});

test('library files: grouping survives junk rows and junk chat titles', () => {
  const rows = fileRows([
    { id: '1', chatId: 'c1' }, { id: '2', source: 'agent' },
    { id: '3' }, null, { id: '4', chatId: 'c1' }, { id: '5', chatId: 'gone' },
  ]);
  const groups = groupFiles(rows, [{ id: 'c1', title: { evil: 1 } }, null, 'junk', { id: 9, title: 'x' }]);
  assert.ok(leavesOk(groups));
  // Hunt groups first, then other-files, then uploads (page order kept).
  assert.deepEqual(groups.map((g) => g.bucket), ['hunt', 'hunt', 'other', 'uploads']);
  assert.equal(groups[0].chatId, 'c1');
  assert.equal(groups[0].title, ''); // object title coerced, page falls back
  assert.equal(groups[0].files.length, 2);
  assert.equal(groups[3].files.length, 2); // upload + null row
  assert.deepEqual(groupFiles(null, null), []);
  assert.deepEqual(groupFiles('junk', {}), []);
});

test('library files: mutations fold back without trusting cached payload', () => {
  assert.deepEqual(prependFile(null, { id: 'a' }), [{ id: 'a' }]);
  assert.deepEqual(prependFile('junk', { id: 'a' }), [{ id: 'a' }]);
  // An upload result without a usable id adds no broken row.
  assert.deepEqual(prependFile([{ id: 'b' }], { name: 'x' }), [{ id: 'b' }]);
  assert.deepEqual(prependFile([{ id: 'b' }], null), [{ id: 'b' }]);
  assert.deepEqual(removeFile([{ id: 'a' }, null, { id: 'b' }], 'a'), [null, { id: 'b' }]);
  assert.deepEqual(removeFile(null, 'a'), []);
});

test('workspace rows: type/kind whitelisted, path/name/label coerced', () => {
  const dir = workspaceRow({ type: 'dir', name: 'hunts', path: 'hunts', updatedAt: '2026-12-19T10:00:00.000Z' });
  assert.deepEqual([dir.type, dir.name, dir.path], ['dir', 'hunts', 'hunts']);
  const junk = workspaceRow({ type: 'symlink', name: {}, label: ['x'], path: 42, kind: 'exe', size: -5, previewable: 1 });
  assert.deepEqual([junk.type, junk.name, junk.label, junk.path, junk.kind, junk.size, junk.previewable],
    ['file', '', '', '', 'other', null, false]);
  const rows = workspaceRows([{ path: 'a.txt' }, { path: 'a.txt' }, {}]);
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  assert.equal(workspaceRows(Array.from({ length: 500 }, () => ({}))).length, 200);
});

test('breadcrumbs and total: junk coerced, unique keys', () => {
  const crumbs = crumbRows([{ name: 'workspace', path: '' }, { name: { x: 1 }, path: 'a' }, null, { name: 'a', path: 'a' }]);
  assert.ok(leavesOk(crumbs));
  assert.equal(new Set(crumbs.map((c) => c.key)).size, crumbs.length);
  assert.equal(crumbs[1].name, '');
  assert.deepEqual(crumbRows('junk'), []);
  assert.equal(countOrZero(12), 12);
  for (const junk of [-1, NaN, Infinity, '12', null, {}]) assert.equal(countOrZero(junk), 0, String(junk));
});
