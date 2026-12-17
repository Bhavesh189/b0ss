// Cycle U (2026-12-17 night round 5): capped-list limits (hunt log,
// authz matrix, business logic) used Number() coercion, so '1e2',
// '2.5', '-5' and ' 5 ' silently became counts; and authenticated API
// responses had no Cache-Control default, so a shared/browser cache
// could store account/hunt JSON. Both fail closed now.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseBoundedLimit } from '../src/lib/pagination.js';

const isValidation = (e) => e?.code === 'validation' && e?.status === 400;
const src = (rel) => fs.readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8');

test('U: parseBoundedLimit accepts plain decimals, clamps to max, defaults when absent', () => {
  assert.equal(parseBoundedLimit(undefined, { fallback: 1000, max: 9999 }), 1000);
  assert.equal(parseBoundedLimit('', { fallback: 40, max: 40 }), 40);
  assert.equal(parseBoundedLimit('25', { fallback: 100, max: 250 }), 25);
  assert.equal(parseBoundedLimit(25, { fallback: 100, max: 250 }), 25);
  assert.equal(parseBoundedLimit('9999', { fallback: 100, max: 250 }), 250);
  assert.equal(parseBoundedLimit('41', { fallback: 40, max: 40 }), 40);
});

test('U: parseBoundedLimit rejects coerced forms instead of guessing a count', () => {
  for (const bad of ['1e2', '0x10', '2.5', '-5', '0', ' 5', '5 ', '+5', 'five', true, ['5'], {}, 2.5, -1, 0]) {
    assert.throws(
      () => parseBoundedLimit(bad, { fallback: 100, max: 250 }),
      isValidation,
      JSON.stringify(bad),
    );
  }
});

test('U: every capped-list route uses the strict parser (no Number coercion left)', () => {
  for (const rel of ['routes/admin.js', 'routes/chats.js', 'routes/findings.js']) {
    const text = src(rel);
    assert.match(text, /parseBoundedLimit\(req\.query\.limit/, rel);
    assert.doesNotMatch(text, /Number\(req\.query\.limit\)/, rel);
  }
});

test('U: API responses are private/no-store by default; public surfaces override', () => {
  const app = src('app.js');
  assert.match(app, /res\.set\('Cache-Control', 'private, no-store'\)/);
  // The default is set in the first middleware, before any router, so a
  // route's own Cache-Control (public Feed, immutable avatar) wins.
  assert.ok(app.indexOf("private, no-store") < app.indexOf("app.use('/v1', v1)"));
  assert.match(src('routes/showcase.js'), /Cache-Control', 'public, max-age=60'/);
  assert.match(src('routes/avatar.js'), /Cache-Control', 'private, max-age=86400, immutable'/);
});
