/*
  Findings viewer helpers — pure functions, no network.
  The live score still comes from the server (GET /findings/cvss); these
  only build the vector string and the draft report markdown.
*/

export const CVSS_METRICS = [
  { key: 'AV', label: 'Attack Vector', values: [['N', 'Network'], ['A', 'Adjacent'], ['L', 'Local'], ['P', 'Physical']] },
  { key: 'AC', label: 'Attack Complexity', values: [['L', 'Low'], ['H', 'High']] },
  { key: 'PR', label: 'Privileges Required', values: [['N', 'None'], ['L', 'Low'], ['H', 'High']] },
  { key: 'UI', label: 'User Interaction', values: [['N', 'None'], ['R', 'Required']] },
  { key: 'S', label: 'Scope', values: [['U', 'Unchanged'], ['C', 'Changed']] },
  { key: 'C', label: 'Confidentiality', values: [['N', 'None'], ['L', 'Low'], ['H', 'High']] },
  { key: 'I', label: 'Integrity', values: [['N', 'None'], ['L', 'Low'], ['H', 'High']] },
  { key: 'A', label: 'Availability', values: [['N', 'None'], ['L', 'Low'], ['H', 'High']] },
];

// Null-prototype: the vector is typed/pasted by the user and parsed on
// every render, so a metric named "constructor"/"__proto__" must be plain
// junk — on a normal object it resolved through Object.prototype and
// ALLOWED[key].has threw, taking the whole War Room down.
const ALLOWED = Object.assign(
  Object.create(null),
  Object.fromEntries(CVSS_METRICS.map((m) => [m.key, new Set(m.values.map(([v]) => v))])),
);

/**
 * Loose client-side check: is this a complete CVSS:3.1 base vector?
 * Only used to decide whether to ask the server for a score; the server
 * is the authority and reports the real error for anything invalid.
 */
export function looseParseVector(input) {
  if (typeof input !== 'string') return null;
  const str = input.trim();
  const body = str.startsWith('CVSS:3.1/') ? str.slice('CVSS:3.1/'.length) : str;
  const metrics = {};
  for (const part of body.split('/')) {
    const [key, value] = part.split(':');
    if (!key || !value || part.split(':').length !== 2) return null;
    if (metrics[key] !== undefined || !ALLOWED[key] || !ALLOWED[key].has(value)) return null;
    metrics[key] = value;
  }
  if (Object.keys(metrics).length !== CVSS_METRICS.length) return null;
  return metrics;
}

/**
 * Sets one metric in a vector string (replaces it, or appends it), keeping
 * the canonical metric order. Returns the new vector string, always with
 * the CVSS:3.1/ prefix once any metric is set.
 */
export function setMetricInVector(input, metricKey, value) {
  const current = looseParseVector(input) ?? parsePartialVector(input);
  // Only a real metric with a spec value may be set: anything else (a
  // value like "N/AC:L") would smuggle extra metrics into the string
  // that is then sent to the server as the user's vector.
  const next = ALLOWED[metricKey]?.has(value) ? { ...current, [metricKey]: value } : current;
  const parts = CVSS_METRICS.filter((m) => next[m.key]).map((m) => `${m.key}:${next[m.key]}`);
  return `CVSS:3.1/${parts.join('/')}`;
}

/** Best-effort read of a possibly incomplete vector (for highlighting picked metrics). */
export function parsePartialVector(input) {
  const out = {};
  if (typeof input !== 'string') return out;
  const body = input.trim().replace(/^CVSS:3\.1\//, '');
  for (const part of body.split('/')) {
    const [key, value] = part.split(':');
    if (key && value && ALLOWED[key]?.has(value)) out[key] = value;
  }
  return out;
}

// One field, one line: finding fields come from the API (and ultimately
// from hunted pages), so a label carrying "\n# …" must not inject its own
// heading/sections into the draft the user copies or downloads. Evidence
// is the body and keeps its lines.
const oneLine = (value) =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
    : '';

/** A draft report built only from the finding's own fields — labelled as such. */
export function draftReportMarkdown(finding) {
  const f = finding && typeof finding === 'object' ? finding : {};
  const cvssVector = oneLine(f.cvssVector);
  const target = oneLine(f.target);
  const status = oneLine(f.status);
  const chatId = oneLine(f.chatId);
  const lines = [
    `# ${oneLine(f.label) || 'Finding'}`,
    '',
    `- Severity: ${oneLine(f.severity) || 'info'}`,
    cvssVector ? `- CVSS: ${cvssVector} — ${oneLine(f.cvssScore)} (${oneLine(f.cvssSeverity)})` : '- CVSS: not scored yet',
    target ? `- Target: ${target}` : null,
    status ? `- Status: ${status}` : null,
    chatId ? `- Hunt: ${chatId}` : null,
    '',
    '## Evidence',
    '',
    typeof f.evidence === 'string' && f.evidence ? f.evidence : 'No evidence recorded.',
    '',
  ];
  return lines.filter((l) => l !== null).join('\n');
}
