/**
 * Workspace browser limits: the /workspace/files route hands the raw query
 * string to listWorkspace, so the service itself must hold the plain-decimal
 * bar every other capped list uses. A fractional limit used to mint a
 * nextCursor with a fractional offset that the very next page rejected as
 * an invalid cursor; junk silently became the default page size. The
 * content viewer's byte limit likewise turned limit=0 into "whole file".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-ws-limit-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const { listWorkspace, openWorkspaceContent } = await import('../src/services/workspaceBrowser.js');
const { workspaceRoot } = await import('../src/storage/workspace.js');

const USER = '0123456789abcdef01234567';
const root = workspaceRoot(USER);
fs.mkdirSync(root, { recursive: true });
for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) {
  fs.writeFileSync(path.join(root, name), `hello ${name}\n`);
}

const isValidation = (err) => err?.status === 400 && err?.code === 'validation';

test('fractional/junk list limits are validation errors, never a broken cursor', async () => {
  for (const bad of ['2.5', '-5', '0', '1e2', '0x10', ' 2', 'abc', ['2'], 2.5, -1, 0]) {
    await assert.rejects(() => listWorkspace(USER, { limit: bad }), isValidation, `limit=${JSON.stringify(bad)}`);
  }
});

test('plain list limits page cleanly and clamp to the cap', async () => {
  const page1 = await listWorkspace(USER, { limit: '2' });
  assert.deepEqual(page1.items.map((i) => i.name), ['a.txt', 'b.txt']);
  assert.ok(page1.nextCursor);
  const page2 = await listWorkspace(USER, { limit: '2', cursor: page1.nextCursor });
  assert.deepEqual(page2.items.map((i) => i.name), ['c.txt', 'd.txt']);
  assert.equal(page2.nextCursor, null);

  const clamped = await listWorkspace(USER, { limit: '9999' });
  assert.equal(clamped.items.length, 4);
  const fallback = await listWorkspace(USER, {});
  assert.equal(fallback.items.length, 4);
  const internal = await listWorkspace(USER, { limit: 100 });
  assert.equal(internal.items.length, 4);
});

test('content byte limit: 0 means zero bytes, junk is a validation error', async () => {
  const zero = await openWorkspaceContent(USER, 'a.txt', { limit: '0' });
  assert.equal(zero.end, -1, 'limit=0 must not widen to the whole file');

  const three = await openWorkspaceContent(USER, 'a.txt', { limit: '3' });
  assert.equal(three.end, 2);

  const whole = await openWorkspaceContent(USER, 'a.txt', {});
  assert.equal(whole.end, whole.size - 1);

  for (const bad of ['2.5', '-1', '1e3', 'abc', ['3'], 2.5]) {
    await assert.rejects(
      () => openWorkspaceContent(USER, 'a.txt', { limit: bad }),
      isValidation,
      `limit=${JSON.stringify(bad)}`,
    );
  }
});
