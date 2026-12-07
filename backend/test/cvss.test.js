/**
 * CVSS v3.1 Base score — verified against the FIRST specification
 * (https://www.first.org/cvss/v3-1/specification-document, section 7.1)
 * and its published example vectors.
 *
 * The expected scores below are the published ones, each hand-checked
 * against the spec formulas (ISS, Impact, Exploitability, Roundup):
 *   10.0 / 8.8 / 3.7  — the vectors from the feature brief
 *   9.8 / 6.1 / 7.8 / 7.5 / 9.1 / 6.5 / 5.4 — published worked examples
 *   (FIRST spec examples; NVD entries; independent CVSS calculators)
 * A wrong weight, a wrong scope branch, or a round-down instead of Roundup
 * fails at least one of these. On the old code path (no cvss.js at all)
 * this file fails to import.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVector, formatVector, baseScore, roundup, severityFor } from '../src/lib/cvss.js';

const CASES = [
  // [vector, score, severity]
  ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H', 10.0, 'critical'],
  ['CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H', 8.8, 'high'],
  ['CVSS:3.1/AV:A/AC:H/PR:N/UI:R/S:U/C:L/I:L/A:N', 3.7, 'low'],
  ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 9.8, 'critical'],
  ['CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', 6.1, 'medium'],
  ['CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H', 7.8, 'high'],
  ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H', 7.5, 'high'],
  ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N', 9.1, 'critical'],
  ['CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N', 6.5, 'medium'],
  ['CVSS:3.1/AV:N/AC:L/PR:L/UI:R/S:C/C:L/I:L/A:N', 5.4, 'medium'],
  ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N', 0.0, 'none'],
];

for (const [vector, score, severity] of CASES) {
  test(`baseScore ${vector} = ${score} ${severity}`, () => {
    const result = baseScore(vector);
    assert.equal(result.score, score);
    assert.equal(result.severity, severity);
    assert.equal(result.vector, vector);
  });
}

test('baseScore accepts a metrics object and canonicalises the vector', () => {
  const result = baseScore({ S: 'U', A: 'H', I: 'H', C: 'H', UI: 'N', PR: 'N', AC: 'L', AV: 'N' });
  assert.deepEqual(result, { score: 9.8, severity: 'critical', vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' });
});

test('roundup: the spec Appendix A function (up to one decimal, never down)', () => {
  assert.equal(roundup(4.02), 4.1);
  assert.equal(roundup(4.0), 4.0);
  assert.equal(roundup(7.482242775), 7.5);
  assert.equal(roundup(0), 0);
  assert.equal(roundup(10), 10);
});

test('severityFor: FIRST bands None 0.0, Low 0.1-3.9, Medium 4.0-6.9, High 7.0-8.9, Critical 9.0-10.0', () => {
  assert.equal(severityFor(0), 'none');
  assert.equal(severityFor(0.1), 'low');
  assert.equal(severityFor(3.9), 'low');
  assert.equal(severityFor(4.0), 'medium');
  assert.equal(severityFor(6.9), 'medium');
  assert.equal(severityFor(7.0), 'high');
  assert.equal(severityFor(8.9), 'high');
  assert.equal(severityFor(9.0), 'critical');
  assert.equal(severityFor(10), 'critical');
});

test('parseVector: bare form works, formatVector round-trips', () => {
  assert.deepEqual(parseVector('AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'), {
    AV: 'N', AC: 'L', PR: 'N', UI: 'N', S: 'U', C: 'H', I: 'H', A: 'H',
  });
  assert.equal(formatVector(parseVector('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H')), 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H');
});

test('parseVector: invalid vectors throw a 400 validation error', () => {
  const bad = [
    '', // empty
    'CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', // wrong version
    'CVSS:4.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', // wrong version
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H', // missing A
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/AC:L', // duplicate AC
    'CVSS:3.1/AV:X/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', // bad AV value
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:Z', // bad A value
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/E:H', // unknown metric E
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/', // trailing junk
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A', // malformed pair
    'CVSS:3.1/av:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', // lowercase metric key
  ];
  for (const vector of bad) {
    assert.throws(() => parseVector(vector), (e) => e.status === 400 && e.code === 'validation', vector);
  }
  // baseScore with a bad metrics object throws the same way.
  assert.throws(() => baseScore({ AV: 'N', AC: 'L', PR: 'N', UI: 'N', S: 'U', C: 'H', I: 'H' }), (e) => e.status === 400);
  assert.throws(() => baseScore({ AV: 'N', AC: 'L', PR: 'N', UI: 'N', S: 'U', C: 'H', I: 'H', A: 'H', E: 'H' }), (e) => e.status === 400);
});
