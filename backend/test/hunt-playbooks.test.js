/**
 * Playbook library (42 playbooks): shape, lookup, enumeration, and the
 * per-hunt consulted-playbooks helper. Pure unit tests, no server, no LLM.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { PLAYBOOKS, listPlaybooks, getPlaybook, enumerateChecks } = await import(
  '../src/services/playbooks.js'
);
const { consultedPlaybooks } = await import('../src/services/huntCoverage.js');

const NEW_IDS = [
  'sqli', 'nosqli', 'xxe', 'ssti', 'command-injection', 'csrf', 'clickjacking',
  'dom-xss', 'directory-traversal', 'file-upload', 'jwt', 'oauth',
  'http-request-smuggling', 'web-cache-poisoning', 'host-header', 'websockets',
  'graphql-api', 'race-conditions', 'prototype-pollution',
  'insecure-deserialization', 'crypto-failures', 'security-misconfiguration',
  'vulnerable-components', 'logging-monitoring', 'api-bola', 'api-broken-auth',
  'api-excessive-data-exposure', 'api-rate-limit', 'api-mass-assignment',
  'api-improper-assets', 'api-unsafe-consumption', 'broken-function-auth',
];

test('PLAYBOOKS has 42 entries: the original 10 first, then the 32 new ones in order', () => {
  assert.equal(PLAYBOOKS.length, 42);
  assert.deepEqual(
    PLAYBOOKS.slice(0, 10).map((p) => p.id),
    ['headers-cors-cookies', 'auth-session', 'idor-access-control', 'xss', 'ssrf', 'open-redirect', 'injection', 'info-disclosure', 'subdomain-takeover', 'business-logic'],
  );
  assert.deepEqual(PLAYBOOKS.slice(10).map((p) => p.id), NEW_IDS);
});

test('every playbook: unique id, non-empty name/when, checks with id/title/method/tools', () => {
  const ids = new Set();
  for (const p of PLAYBOOKS) {
    assert.equal(typeof p.id, 'string');
    assert.ok(p.id.length > 0, 'id is non-empty');
    assert.ok(!ids.has(p.id), `duplicate playbook id: ${p.id}`);
    ids.add(p.id);
    assert.ok(typeof p.name === 'string' && p.name.length > 0, `${p.id}: name is non-empty`);
    assert.ok(typeof p.when === 'string' && p.when.length > 0, `${p.id}: when is non-empty`);
    // The two original 2-check playbooks (open-redirect, subdomain-takeover)
    // predate the 3-check minimum and are kept byte-identical; every other
    // playbook, including all 32 new ones, has at least 3 checks.
    const min = ['open-redirect', 'subdomain-takeover'].includes(p.id) ? 2 : 3;
    assert.ok(p.checks.length >= min, `${p.id}: at least ${min} checks, got ${p.checks.length}`);
    // The 3-5 check range is the rule for the 32 new playbooks; the original
    // 10 are kept byte-identical (auth-session has 6 checks).
    for (const c of p.checks) {
      assert.ok(typeof c.id === 'string' && c.id.length > 0, `${p.id}: check id is non-empty`);
      assert.ok(typeof c.title === 'string' && c.title.length > 0, `${p.id}/${c.id}: title is non-empty`);
      assert.ok(typeof c.method === 'string' && c.method.length > 0, `${p.id}/${c.id}: method is non-empty`);
      assert.ok(Array.isArray(c.tools) && c.tools.length > 0, `${p.id}/${c.id}: tools is non-empty`);
    }
  }
  assert.equal(ids.size, 42);
});

test('the 32 new playbooks each have 3-5 checks', () => {
  for (const id of NEW_IDS) {
    const p = getPlaybook(id);
    assert.ok(p, `new playbook exists: ${id}`);
    assert.ok(p.checks.length >= 3 && p.checks.length <= 5, `${id}: ${p.checks.length} checks`);
  }
});

test('get_playbook returns the full check list for every id, including all 32 new ones', () => {
  for (const p of PLAYBOOKS) {
    const got = getPlaybook(p.id);
    assert.ok(got, `get_playbook finds ${p.id}`);
    assert.equal(got.id, p.id);
    assert.deepEqual(got.checks, p.checks, `${p.id}: full checks returned`);
  }
  assert.equal(getPlaybook('nope'), null);
  assert.equal(getPlaybook(''), null);
});

test('enumerateChecks works for a new id and errors for an unknown id', () => {
  const res = enumerateChecks('sqli', 'https://example.com/search?q=x');
  assert.equal(res.ok, true);
  assert.equal(res.bugClass, 'sqli');
  assert.equal(res.name, 'SQL injection');
  assert.equal(res.target, 'https://example.com/search?q=x');
  assert.equal(res.cases.length, getPlaybook('sqli').checks.length);
  assert.ok(res.cases.every((c) => c.status === 'not-run'));
  const bad = enumerateChecks('no-such-class', 'https://example.com');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /No playbook: no-such-class/);
});

test('listPlaybooks returns 42 entries with a check count each', () => {
  const list = listPlaybooks();
  assert.equal(list.length, 42);
  assert.deepEqual(list.map((p) => p.id), PLAYBOOKS.map((p) => p.id));
  for (const [i, entry] of list.entries()) {
    assert.equal(entry.checks, PLAYBOOKS[i].checks.length, `${entry.id}: check count matches`);
    assert.equal(entry.name, PLAYBOOKS[i].name);
  }
});

test('consultedPlaybooks: empty activity -> count 0, missing 42', () => {
  const res = consultedPlaybooks([]);
  assert.deepEqual(res.consulted, []);
  assert.equal(res.count, 0);
  assert.equal(res.total, 42);
  assert.equal(res.missing.length, 42);
  assert.deepEqual(res.missing, PLAYBOOKS.map((p) => p.id));
  assert.deepEqual(consultedPlaybooks().missing.length, 42, 'undefined activity is empty');
});

test('consultedPlaybooks: mixed activity keeps first-seen order, ignores noise and repeats', () => {
  const res = consultedPlaybooks([
    { tool: 'http_fetch', host: 'example.com' },
    { tool: 'get_playbook', playbookId: 'sqli', host: 'example.com' },
    { tool: 'verify_finding', playbookId: 'xss', host: 'example.com', reproduced: true },
    { tool: 'get_playbook', playbookId: 'sqli', host: 'example.com' },
    { tool: 'get_playbook', playbookId: 'no-such-playbook', host: 'example.com' },
    { tool: 'http_probe', host: 'example.com' },
  ]);
  assert.deepEqual(res.consulted, ['sqli', 'xss']);
  assert.equal(res.count, 2);
  assert.equal(res.total, 42);
  assert.equal(res.missing.length, 40);
  assert.ok(!res.missing.includes('sqli') && !res.missing.includes('xss'));
  assert.ok(!res.consulted.includes('no-such-playbook'), 'unknown ids are ignored');
});

test('consultedPlaybooks: verify_finding alone counts as consulted', () => {
  const res = consultedPlaybooks([
    { tool: 'verify_finding', playbookId: 'jwt', host: 'example.com', reproduced: false },
  ]);
  assert.deepEqual(res.consulted, ['jwt']);
  assert.equal(res.count, 1);
});
