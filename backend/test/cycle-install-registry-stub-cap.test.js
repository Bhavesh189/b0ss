/**
 * Cron cycle 2026-12-19 (backend): fetchJson's stub shortcut
 * (`if (!res.body?.getReader && res.json) return await res.json()`)
 * skipped the registry metadata cap entirely — no declared-length
 * check, no size check — so a non-stream response could hand back
 * unbounded parsed metadata on the 1 GB VM. The streaming path was
 * already capped; the stub path now goes through the same bounded
 * read (declared length refused unread, json-only stubs measured
 * after parse, small stubs keep working). Same audit: the npm spec
 * regex let '@' inside the name class, so 'npm:pkg@1.2.3' parsed the
 * name as 'pkg@1.2.3' with no version — every pinned install fetched
 * 'pkg%401.2.3/latest'. Name is now [@scope/]name only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { resolvePackage, MAX_REGISTRY_BYTES } = await import('../src/services/installTool.js');

test.after(() => t.teardown());

const jsonStub = ({ payload, declared = null, onJson = null }) => ({
  ok: true,
  status: 200,
  headers: { get: (n) => (n === 'content-length' ? declared : 'application/json') },
  json: async () => { onJson?.(); return payload; },
});

const goodMeta = { version: '1.2.3', dist: { tarball: 'https://registry.npmjs.org/fake/-/fake-1.2.3.tgz', integrity: '' } };

test('registry stub declaring over-cap length is refused unread', async () => {
  let jsonCalled = 0;
  const fetchFn = async () => jsonStub({
    payload: goodMeta,
    declared: String(MAX_REGISTRY_BYTES + 1),
    onJson: () => { jsonCalled += 1; },
  });
  await assert.rejects(() => resolvePackage('npm:fake@1.2.3', fetchFn), /registry metadata/);
  assert.equal(jsonCalled, 0, 'over-cap declared body must never be parsed');
});

test('registry stub with over-cap payload and no declared length is refused', async () => {
  const big = { ...goodMeta, pad: 'x'.repeat(MAX_REGISTRY_BYTES + 1024) };
  const fetchFn = async () => jsonStub({ payload: big });
  await assert.rejects(() => resolvePackage('npm:fake@1.2.3', fetchFn), /registry metadata/);
});

test('small json-only registry stub still resolves (compat)', async () => {
  const fetchFn = async () => jsonStub({ payload: goodMeta });
  const out = await resolvePackage('npm:fake@1.2.3', fetchFn);
  assert.equal(out.url, goodMeta.dist.tarball);
  assert.equal(out.source, 'npm:fake@1.2.3');
});

test('npm spec version is not swallowed into the package name', async () => {
  const seen = [];
  const fetchFn = async (url) => { seen.push(String(url)); return jsonStub({ payload: goodMeta }); };
  await resolvePackage('npm:fake@1.2.3', fetchFn);
  await resolvePackage('npm:@scope/pkg@2.0.0', fetchFn);
  await resolvePackage('npm:fake', fetchFn);
  await resolvePackage('npm:fake@latest', fetchFn);
  assert.deepEqual(seen, [
    'https://registry.npmjs.org/fake/1.2.3',
    'https://registry.npmjs.org/%40scope/pkg/2.0.0',
    'https://registry.npmjs.org/fake/latest',
    'https://registry.npmjs.org/fake/latest',
  ]);
});

test('junk package specs never reach the network', async () => {
  let fetched = 0;
  const fetchFn = async () => { fetched += 1; return jsonStub({ payload: goodMeta }); };
  const junk = ['', 'npm:', 'npm:@', 'npm:@scope', 'npm:@scope/', 'npm:/pkg', 'npm:pkg@',
    'npm:pkg name@1', 'npm:../etc@1', 'npm:pkg/../x@1', 'pypi:', 'pypi:pkg@1', 'gem:pkg@1',
    null, undefined, 42, {}];
  for (const spec of junk) {
    await assert.rejects(() => resolvePackage(spec, fetchFn), /package must look like/, String(spec));
  }
  assert.equal(fetched, 0);
});

test('junk json stub payloads fail cleanly, never crash', async () => {
  for (const payload of [null, 'nope', 42, []]) {
    const fetchFn = async () => jsonStub({ payload });
    await assert.rejects(() => resolvePackage('npm:fake@1.2.3', fetchFn), /No tarball published/);
  }
  const throwing = async () => ({
    ok: true, status: 200,
    headers: { get: () => 'application/json' },
    json: async () => { throw new Error('bad json'); },
  });
  await assert.rejects(() => resolvePackage('npm:fake@1.2.3', throwing));
});
