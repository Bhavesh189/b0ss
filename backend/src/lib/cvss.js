/**
 * CVSS v3.1 Base score — pure implementation of the FIRST specification
 * (https://www.first.org/cvss/v3-1/specification-document, section 7.1).
 *
 * Only the Base metrics are scored: AV, AC, PR, UI, S, C, I, A.
 * No network, no AI, no state — safe to call from routes, services and tests.
 *
 * Weights are the spec's Table 16. Formulas:
 *   ISS           = 1 - (1-C) x (1-I) x (1-A)
 *   Impact        = 6.42 x ISS                                    (Scope Unchanged)
 *                 = 7.52 x (ISS - 0.029) - 3.25 x (ISS - 0.02)^15 (Scope Changed)
 *   Exploitability = 8.22 x AV x AC x PR x UI
 *                   (PR is 0.68 / 0.50 for Low / High when Scope is Changed)
 *   BaseScore     = 0 if Impact <= 0, else
 *                   Roundup(min(Impact + Exploitability, 10))              (Scope Unchanged)
 *                   Roundup(min(1.08 x (Impact + Exploitability), 10))     (Scope Changed)
 *
 * Roundup is the spec's Appendix A function, as in FIRST's reference
 * implementation: round to 5 decimal places first (absorbs float noise, so
 * a true 4.0 stays 4.0), then round up to one decimal place.
 */

import { errors } from './errors.js';

export const METRIC_ORDER = ['AV', 'AC', 'PR', 'UI', 'S', 'C', 'I', 'A'];

/** Allowed values per metric, in the order the spec lists them. */
export const METRIC_VALUES = Object.assign(Object.create(null), {
  AV: ['N', 'A', 'L', 'P'],
  AC: ['L', 'H'],
  PR: ['N', 'L', 'H'],
  UI: ['N', 'R'],
  S: ['U', 'C'],
  C: ['N', 'L', 'H'],
  I: ['N', 'L', 'H'],
  A: ['N', 'L', 'H'],
});

const WEIGHTS = Object.assign(Object.create(null), {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  // PR depends on Scope: [unchanged, changed]
  PR: { N: [0.85, 0.85], L: [0.62, 0.68], H: [0.27, 0.5] },
  UI: { N: 0.85, R: 0.62 },
  C: { N: 0, L: 0.22, H: 0.56 },
  I: { N: 0, L: 0.22, H: 0.56 },
  A: { N: 0, L: 0.22, H: 0.56 },
});

const VECTOR_PREFIX = 'CVSS:3.1';

/** Smallest number with one decimal place that is >= the input (spec Roundup). */
export function roundup(input) {
  const scaled = Math.round(input * 100000);
  if (scaled % 10000 === 0) return scaled / 100000;
  return (Math.floor(scaled / 10000) + 1) * 10000 / 100000;
}

export function severityFor(score) {
  if (score <= 0) return 'none';
  if (score < 4.0) return 'low';
  if (score < 7.0) return 'medium';
  if (score < 9.0) return 'high';
  return 'critical';
}

function fail(message) {
  throw errors.validation(message, { field: 'vector' });
}

function checkMetrics(metrics) {
  for (const key of METRIC_ORDER) {
    const value = metrics[key];
    if (value === undefined || value === null || value === '') fail(`CVSS vector is missing ${key}`);
    if (!METRIC_VALUES[key].includes(value)) fail(`Unknown value ${key}:${value} in CVSS vector`);
  }
  for (const key of Object.keys(metrics)) {
    if (!METRIC_ORDER.includes(key)) fail(`Unknown metric ${key} in CVSS vector`);
  }
  return metrics;
}

/**
 * Parses a CVSS v3.1 Base vector string into its eight metrics.
 * Accepts "CVSS:3.1/AV:N/..." (and the bare "AV:N/..." form); anything else
 * — wrong version, missing metric, unknown metric or value, duplicates,
 * trailing junk — throws a 400 validation error.
 */
export function parseVector(input) {
  if (typeof input !== 'string' || !input.trim()) fail('A CVSS:3.1 vector is required');
  const str = input.trim();
  const body = str.startsWith(`${VECTOR_PREFIX}/`) ? str.slice(VECTOR_PREFIX.length + 1) : str;
  if (/^CVSS:/i.test(str) && !str.startsWith(`${VECTOR_PREFIX}/`)) fail('Only CVSS:3.1 vectors are supported');
  const parts = body.split('/');
  // Null-prototype: a metric named "constructor"/"__proto__" must read as
  // an unknown metric, not as a duplicate via Object.prototype.
  const metrics = Object.create(null);
  for (const part of parts) {
    const [key, value] = part.split(':');
    if (!key || value === undefined || part.split(':').length !== 2) fail(`Could not read "${part}" in CVSS vector`);
    if (metrics[key] !== undefined) fail(`Duplicate metric ${key} in CVSS vector`);
    metrics[key] = value;
  }
  checkMetrics(metrics);
  return { ...metrics }; // plain object out; only the 8 validated metrics remain
}

/** Canonical "CVSS:3.1/AV:N/AC:L/..." string for a metrics object. */
export function formatVector(metrics) {
  checkMetrics(metrics);
  return `${VECTOR_PREFIX}/${METRIC_ORDER.map((k) => `${k}:${metrics[k]}`).join('/')}`;
}

/**
 * Scores a vector string or a metrics object.
 * Returns { score, severity, vector } — score is 0.0–10.0 rounded per the
 * spec, severity is one of none/low/medium/high/critical, vector is the
 * canonical string.
 */
export function baseScore(input) {
  const metrics = typeof input === 'string' ? parseVector(input) : checkMetrics({ ...input });
  const scopeChanged = metrics.S === 'C';
  const pr = WEIGHTS.PR[metrics.PR][scopeChanged ? 1 : 0];

  const iss = 1 - (1 - WEIGHTS.C[metrics.C]) * (1 - WEIGHTS.I[metrics.I]) * (1 - WEIGHTS.A[metrics.A]);
  const impact = scopeChanged ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  const exploitability = 8.22 * WEIGHTS.AV[metrics.AV] * WEIGHTS.AC[metrics.AC] * pr * WEIGHTS.UI[metrics.UI];

  let score = 0;
  if (impact > 0) {
    score = scopeChanged
      ? roundup(Math.min(1.08 * (impact + exploitability), 10))
      : roundup(Math.min(impact + exploitability, 10));
  }
  // Keep one decimal in the JSON (9.8 not 9.800000000000001).
  score = Math.round(score * 10) / 10;
  return { score, severity: severityFor(score), vector: formatVector(metrics) };
}
