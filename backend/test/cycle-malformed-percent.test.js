/**
 * Malformed percent-escapes in target-controlled text must never crash a
 * hunter path or erase identity: a `%zz` path segment before the id made
 * mutate-id control construction throw URIError (instead of mutating the
 * id or returning its error code), one bad DuckDuckGo redirect killed the
 * whole search parse, and a malformed segment zeroed a finding's object
 * identity so /users/%zz/111 and /users/%zz/222 fingerprinted as the same
 * bug. Safe decode = keep the raw text when decoding fails.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-malformed-percent-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { buildControlRequest } = await import('../src/services/blindCheck.js');
const { parseDuckDuckGo } = await import('../src/services/recon.js');
const { findingFingerprint } = await import('../src/services/evidence.js');

test('mutate-id: malformed segment before the id does not throw; id still mutated', () => {
  const out = buildControlRequest('mutate-id', {
    method: 'GET', url: 'https://example.com/users/%zz/123', headers: {},
  }, { claimActor: 'B' });
  assert.equal(out.error, undefined);
  assert.match(out.request.url, /^https:\/\/example\.com\/users\/%zz\/\d+$/);
  assert.ok(!out.request.url.endsWith('/123'));
});

test('mutate-id: malformed segment with no id returns the error code, never throws', () => {
  const out = buildControlRequest('mutate-id', {
    method: 'GET', url: 'https://example.com/users/%zz/profile', headers: {},
  }, { claimActor: 'B' });
  assert.equal(out.error, 'mutate-id-no-id-found');
});

test('mutate-id: percent-encoded id is still recognised and mutated', () => {
  const out = buildControlRequest('mutate-id', {
    method: 'GET', url: 'https://example.com/users/%31%32%33', headers: {},
  }, { claimActor: 'B' });
  assert.equal(out.error, undefined);
  assert.match(out.request.url, /^https:\/\/example\.com\/users\/\d+$/);
  assert.ok(!out.request.url.endsWith('/123'));
});

test('parseDuckDuckGo: one malformed redirect does not kill the other results', () => {
  const html = '<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=%zz&amp;rut=x">Bad</a><a class="result__snippet">s</a></div>'
    + '<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fok">Good</a><a class="result__snippet">s2</a></div>';
  const out = parseDuckDuckGo(html);
  assert.deepEqual(out.map((r) => r.url), ['https://example.com/ok']);
});

test('findingFingerprint: malformed segment keeps distinct objects distinct', () => {
  const a = findingFingerprint({ bugClass: 'idor', target: 'https://example.com/users/%zz/111', method: 'GET' });
  const b = findingFingerprint({ bugClass: 'idor', target: 'https://example.com/users/%zz/222', method: 'GET' });
  const aAgain = findingFingerprint({ bugClass: 'idor', target: 'https://example.com/users/%zz/111', method: 'GET' });
  assert.notEqual(a, b, 'different object ids must not merge');
  assert.equal(a, aAgain, 'same target stays stable');
  const q1 = findingFingerprint({ bugClass: 'idor', target: 'https://example.com/%zz/view?id=111', method: 'GET' });
  const q2 = findingFingerprint({ bugClass: 'idor', target: 'https://example.com/%zz/view?id=222', method: 'GET' });
  assert.notEqual(q1, q2, 'id param identity survives a malformed segment');
});
