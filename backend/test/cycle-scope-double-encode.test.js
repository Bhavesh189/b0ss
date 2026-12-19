/**
 * Cron cycle 2026-12-19 (backend): scope path matching only checked the
 * RAW path for encoded separator/dot tricks, so a double-encoded escape
 * (https://example.com/app/%252e%252e/admin against an /app asset) was
 * authorised — any target/proxy decoding twice resolves it to /admin.
 * The deny side deep-decoded but never resolved dot segments or
 * ;path-params, and gave up entirely on trick-laden targets the strict
 * parse rejects, so a deny on /admin missed /x/../admin,
 * /%252e%252e/admin, /..;/admin, /admin;jsessionid=1 and /admin. —
 * all of which can serve /admin.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { assetMatchesTarget, matchesDenyRef } = await import('../src/lib/scopeMatch.js');

const APP = { identifier: 'https://example.com/app' };

test('allow: multi-layer encoded dot-segment escapes never match', () => {
  for (const target of [
    'https://example.com/app/%252e%252e/admin', // double-encoded ../
    'https://example.com/app/%25252e%25252e/admin', // triple-encoded
    'https://example.com/app/.%252e/admin', // mixed literal + encoded dot
    'https://example.com/app/%252e./admin',
    'https://example.com/app%252f..%252fadmin', // encoded separators around ..
    'https://example.com/app/%252e%252e%253b/admin', // ..; after two decodes
    'https://example.com/app/%255c..%255cadmin', // encoded backslashes
    'https://example.com/app/%2e%2e/admin', // single-encoded (already denied)
    'https://example.com/app/../admin', // literal (URL-normalised)
    'https://example.com/app/..;/admin', // semicolon dot segment
  ]) {
    assert.equal(assetMatchesTarget(APP, target), false, target);
  }
});

test('allow: ordinary and merely double-encoded paths still match', () => {
  for (const target of [
    'https://example.com/app',
    'https://example.com/app/ok/page',
    'https://example.com/app/file%252etxt', // literal %2e in a filename
    'https://example.com/app/%2561dmin', // double-encoded ordinary letter
    'https://example.com/%61pp/x', // single-encoded ordinary letter
  ]) {
    assert.equal(assetMatchesTarget(APP, target), true, target);
  }
  // Segment boundary and host rules unchanged.
  assert.equal(assetMatchesTarget(APP, 'https://example.com/apple'), false);
  assert.equal(assetMatchesTarget(APP, 'https://evil.com/app/x'), false);
});

test('deny: dot-segment and encoding variants of the denied path match', () => {
  const rule = { identifier: 'example.com', pathPrefix: '/admin' };
  for (const url of [
    'https://example.com/admin',
    'https://example.com/admin/users',
    'https://example.com/x/../admin',
    'https://example.com/%252e%252e/admin',
    'https://example.com/..;/admin',
    'https://example.com/admin;jsessionid=1',
    'https://example.com/admin.',
    'https://example.com/admin%20',
    'https://sub.example.com/admin', // host deny covers subdomains
  ]) {
    assert.equal(matchesDenyRef(rule, { url, method: 'GET' }), true, url);
  }
});

test('deny: path-scoped deny still respects boundaries and hosts', () => {
  const rule = { identifier: 'example.com', pathPrefix: '/admin' };
  assert.equal(matchesDenyRef(rule, { url: 'https://example.com/administrator' }), false);
  assert.equal(matchesDenyRef(rule, { url: 'https://example.com/app/admin' }), false);
  assert.equal(matchesDenyRef(rule, { url: 'https://evil.com/admin' }), false);
  assert.equal(matchesDenyRef(rule, { url: 'https://example.com@evil.com/admin' }), false, 'userinfo host is evil.com');
  // Bare-host (host-level tool) target: path deny does not veto.
  assert.equal(matchesDenyRef(rule, { host: 'example.com' }), false);
  // A deny prefix carrying its own dot segments resolves before matching.
  assert.equal(
    matchesDenyRef({ identifier: 'example.com', pathPrefix: '/app/../admin' }, { url: 'https://example.com/admin' }),
    true,
  );
});

test('deny: trick-laden targets cannot dodge a host deny', () => {
  const rule = { identifier: 'example.com' };
  assert.equal(matchesDenyRef(rule, { url: 'https://%65xample.com/admin' }), true, 'percent-encoded host');
  assert.equal(matchesDenyRef(rule, { url: 'https://example.com/..;/admin' }), true, 'unparseable path');
  assert.equal(matchesDenyRef(rule, { url: 'https://evil.com/admin' }), false);
  // Method scoping unchanged.
  const postOnly = { identifier: 'example.com', pathPrefix: '/admin', methods: ['POST'] };
  assert.equal(matchesDenyRef(postOnly, { url: 'https://example.com/x/../admin', method: 'GET' }), false);
  assert.equal(matchesDenyRef(postOnly, { url: 'https://example.com/x/../admin', method: 'POST' }), true);
});
