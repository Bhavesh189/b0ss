/**
 * Prototype-named values must never resolve through Object.prototype in
 * the remaining core (non-hunt) backend dictionaries. These values are
 * model/provider/stored-controlled: a scope ref of
 * "constructor://example.com" parsed as a valid asset with port = the
 * Object function (only http/https may parse), findPrice('constructor')
 * and findPrice('__proto__') threw "not iterable" instead of pricing an
 * unknown model on the expensive side, a run_command of "constructor …"
 * put "function Object() { [native code] }" in the on-screen status
 * label (and a tool named "constructor" produced state: undefined),
 * differential sweep ranking returned NaN, and the scanner noise-cap
 * check invented a cap of 1 for a command named "constructor".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScopeRef } from '../src/lib/scopeMatch.js';
import { findPrice, costUsd } from '../src/config/pricing.js';
import { toolStatus } from '../src/services/statusLabel.js';
import { rankSweepResult } from '../src/services/differentialBatch.js';
import { validateScannerRate } from '../src/services/sandbox.js';
import { toolResultCap } from '../src/services/contextCost.js';
import { parseVector, baseScore } from '../src/lib/cvss.js';

const PROTO_NAMES = ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf'];

test('scope refs only parse for http/https, never a prototype-named scheme', () => {
  for (const name of PROTO_NAMES) {
    assert.equal(parseScopeRef(`${name}://example.com`), null, `scheme ${name}`);
  }
  assert.deepEqual(parseScopeRef('https://example.com'), {
    scheme: 'https', host: 'example.com', port: 443, path: null, wildcard: false, cidr: null,
  });
  assert.equal(parseScopeRef('http://example.com:8080/a').port, 8080);
});

test('unknown prototype-named models price as unknown, never throw', () => {
  for (const name of PROTO_NAMES) {
    const price = findPrice(name);
    assert.equal(price.known, false, `known ${name}`);
    assert.equal(price.key, null, `key ${name}`);
    assert.ok(Number.isFinite(price.input) && price.input > 0, `input ${name}`);
    assert.ok(Number.isFinite(costUsd(name, 1000, 1000)), `cost ${name}`);
  }
  // Real models untouched, including prefix matching.
  assert.equal(findPrice('muse-spark-1.3').known, true);
  assert.equal(findPrice('meta/muse-spark-1.3:low').key, 'muse-spark-1.3');
});

test('status labels never carry native code or an undefined state', () => {
  for (const name of PROTO_NAMES) {
    const status = toolStatus(name, {});
    assert.equal(status.state, 'thinking', `state ${name}`);
    assert.ok(!status.label.includes('native code'), `label ${name}`);
    const cmd = toolStatus('run_command', { command: `${name} example.com` });
    assert.ok(!cmd.label.includes('native code'), `command label ${name}: ${cmd.label}`);
    const programs = toolStatus('list_programs', { platform: name });
    assert.ok(!programs.label.includes('native code'), `platform label ${name}`);
  }
  assert.equal(toolStatus('run_command', { command: 'nmap example.com' }).label, 'Scanning ports on example.com');
  assert.equal(toolStatus('list_programs', { platform: 'hackerone' }).label, 'Finding HackerOne programs');
  assert.equal(toolStatus('web_search', { query: 'x' }).state, 'searching');
});

test('sweep ranking stays numeric for prototype-named hint/cell kinds', () => {
  for (const name of PROTO_NAMES) {
    assert.equal(rankSweepResult({ hints: [{ kind: name }] }), 9, `hint ${name}`);
    assert.equal(rankSweepResult({ authz: { cells: [{ state: name }] } }), 9, `cell ${name}`);
  }
  assert.equal(rankSweepResult({ hints: [{ kind: 'unauthenticated-access' }] }), 0);
  assert.equal(rankSweepResult({ authz: { cells: [{ state: 'leak' }] } }), 0);
});

test('scanner noise caps apply only to real scanners and real flags', () => {
  for (const name of PROTO_NAMES) {
    assert.deepEqual(validateScannerRate(name, ['length', '5']), { ok: true }, `command ${name}`);
    assert.deepEqual(validateScannerRate('ffuf', [name, '5']), { ok: true }, `flag ${name}`);
  }
  assert.deepEqual(validateScannerRate('ffuf', ['-rate', '5']), { ok: true });
  assert.equal(validateScannerRate('ffuf', ['-rate', '500']).ok, false);
  assert.equal(validateScannerRate('nmap', ['--max-rate', '500']).ok, false);
});

test('tool-result caps fall back to the default for prototype names', () => {
  for (const name of PROTO_NAMES) {
    assert.equal(toolResultCap(name), toolResultCap('some-unknown-tool'), `cap ${name}`);
  }
  assert.equal(toolResultCap('http_fetch'), 4200);
});

test('CVSS prototype-named metrics are unknown metrics, not duplicates', () => {
  const base = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H';
  for (const name of PROTO_NAMES) {
    assert.throws(() => parseVector(`${base}/${name}:X`), /Unknown metric/, `metric ${name}`);
  }
  assert.equal(baseScore(base).score, 9.8);
  assert.equal(parseVector(base).AV, 'N');
});
