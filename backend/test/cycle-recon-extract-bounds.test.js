/**
 * extractJsArtefacts runs over target-controlled JS (up to 2 MB page +
 * 8 x 512 KB scripts). It must stay linear and bounded: line numbers
 * from a precomputed offset table (not a slice+split per match), and a
 * hard cap per category so a crafted bundle cannot stall the worker
 * or balloon memory with hundreds of thousands of artefacts that the
 * caller then slices to 50/20/10/30/20 anyway.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJsArtefacts } from '../src/services/recon.js';

test('line numbers stay correct across a multi-line bundle', () => {
  const js = ['const a = 1;', 'fetch("/api/users");', '', '// TODO secret here', 'const k = "sk-abcdefghijklmnop";'].join('\n');
  const out = extractJsArtefacts(js, { where: 'app.js' });
  assert.ok(out.endpoints.some((e) => e.value === '/api/users' && e.where === 'app.js:2'));
  assert.ok(out.comments.some((c) => c.where === 'app.js:4'));
  assert.ok(out.secrets.some((s) => s.where === 'app.js:5'));
});

test('a match-dense bundle is capped per category, not collected whole', () => {
  const endpoints = Array.from({ length: 5000 }, (_, i) => `"/api/item${i}"`).join(';');
  const out = extractJsArtefacts(endpoints);
  assert.ok(out.endpoints.length <= 1000, `endpoints ${out.endpoints.length}`);
  assert.ok(out.endpoints.length >= 50, 'still finds plenty for the caller slice');

  const routes = '/admin/'.repeat(5000);
  assert.ok(extractJsArtefacts(routes).routes.length <= 1000);

  const maps = Array.from({ length: 1000 }, (_, i) => `//# sourceMappingURL=map${i}.js.map`).join('\n');
  assert.ok(extractJsArtefacts(maps).sourceMaps.length <= 200);
});

test('secret and source-map values are length-capped', () => {
  const js = `const api_key = "${'a'.repeat(100000)}";\n//# sourceMappingURL=${'b'.repeat(100000)}`;
  const out = extractJsArtefacts(js);
  assert.ok(out.secrets.length >= 1);
  for (const s of out.secrets) assert.ok(s.value.length <= 512, `secret value ${s.value.length}`);
  for (const m of out.sourceMaps) assert.ok(m.value.length <= 512, `map value ${m.value.length}`);
});

test('extraction over a 2 MB match-dense bundle stays fast (linear, not quadratic)', () => {
  const src = "'/api/x';".repeat(220000); // ~2 MB, the analyzeJs page cap
  const t0 = Date.now();
  const out = extractJsArtefacts(src);
  const ms = Date.now() - t0;
  assert.equal(out.endpoints.length, 1);
  assert.ok(ms < 2000, `took ${ms}ms`);
});
