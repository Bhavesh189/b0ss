/**
 * Deterministic probe_input pack (non-stop cycle, original B0SS code).
 *
 * The model used to hand-craft injection probes one http_fetch at a
 * time: inconsistent payloads, no baseline, reflection read as "XSS",
 * and no record of which families were actually tried on a parameter.
 * This pack makes input probing a code-run, repeatable experiment:
 *
 *  - a BENIGN baseline request first (same shape, harmless value), so
 *    every signal is a diff against how the parameter normally behaves;
 *  - a fixed, ordered payload set per family — reflection, SQL error,
 *    SSTI arithmetic, path traversal, open redirect — with a marker
 *    derived deterministically from url+param (same input, same
 *    marker, every run; no randomness to chase);
 *  - code-side signal detection: raw vs encoded reflection context,
 *    database error signatures, template arithmetic actually
 *    evaluated (31337*7 -> 219359, absent from baseline), passwd-file
 *    shape, redirect Location pointing at the probe value;
 *  - brakes: sequential, hard request cap, stops on governor/429/503,
 *    every hop scope-checked. The open-redirect probe uses
 *    captureRefusedRedirect: the out-of-scope Location IS the artefact
 *    and it is never fetched.
 *
 * Signals are LEADS, never findings. Plain reflection is not XSS, an
 * error string is not SQLi, and each signal still needs the evidence
 * gate (verify_finding blind pair) before anything is claimed.
 * Payloads are detection-only: no destructive, exfiltrating or
 * state-changing values.
 */
import crypto from 'node:crypto';
import { errors } from '../lib/errors.js';
import { scopeCheckedFetch } from './brakes.js';

export const PROBE_LIMITS = Object.freeze({ maxProbes: 16, defaultProbes: 12 });
export const PROBE_FAMILIES = Object.freeze(['reflection', 'sqli', 'ssti', 'traversal', 'redirect']);

/** Deterministic marker for one url+param (stable across runs). */
export function probeMarker(url, param) {
  const hash = crypto.createHash('sha256').update(`${url}|${param}`).digest('hex').slice(0, 8);
  return `b0ss${hash}`;
}

const SQL_ERROR_RE = /(SQL syntax|mysql_fetch|ORA-\d{5}|PostgreSQL.*ERROR|pg_query|SQLite\/JDBC|sqlite3\.OperationalError|Microsoft OLE DB|ODBC SQL Server|Unclosed quotation mark|quoted string not properly terminated|syntax error at or near)/i;
const PASSWD_RE = /root:[^:\n]*:0:0:/;

/**
 * The fixed payload pack for one marker. Pure: same marker in, same
 * probes out, in the same order.
 */
export function planProbes({ marker, families = PROBE_FAMILIES } = {}) {
  const m = String(marker ?? 'b0ssprobe');
  const wanted = (Array.isArray(families) && families.length ? families : PROBE_FAMILIES)
    .filter((f) => PROBE_FAMILIES.includes(f));
  const pack = {
    reflection: [
      { id: 'reflect-plain', value: m },
      { id: 'reflect-html', value: `<${m}>` },
      { id: 'reflect-quote', value: `"${m}'` },
    ],
    sqli: [
      { id: 'sqli-quote', value: `${m}'` },
      { id: 'sqli-boolean-true', value: `' OR '1'='1` },
      { id: 'sqli-boolean-false', value: `' OR '1'='2` },
    ],
    ssti: [
      { id: 'ssti-curly', value: `{{31337*7}}${m}` },
      { id: 'ssti-dollar', value: `\${31337*7}${m}` },
      { id: 'ssti-erb', value: `<%= 31337*7 %>${m}` },
    ],
    traversal: [
      { id: 'trav-dotdot', value: `../../../../etc/passwd` },
      { id: 'trav-encoded', value: `..%2f..%2f..%2f..%2fetc%2fpasswd` },
    ],
    redirect: [
      { id: 'redirect-absolute', value: `https://example.com/${m}` },
      { id: 'redirect-protocol-relative', value: `//example.com/${m}` },
    ],
  };
  const probes = [];
  for (const family of PROBE_FAMILIES) {
    if (!wanted.includes(family)) continue;
    for (const probe of pack[family]) probes.push({ family, ...probe });
  }
  return probes;
}

/** Judge one probe response against the baseline. Pure. */
export function detectSignal(probe, { status, body = '', headers = {}, redirectRefused = null } = {}, baseline = {}) {
  const text = String(body ?? '');
  const baseText = String(baseline.body ?? '');
  const signals = [];
  const lengthDelta = text.length - baseText.length;
  if (probe.family === 'reflection') {
    if (text.includes(probe.value) && !baseText.includes(probe.value)) {
      const raw = probe.value.includes('<') || probe.value.includes('"');
      signals.push({
        kind: raw ? 'reflection-raw-metachars' : 'reflection-plain',
        detail: raw
          ? 'Probe reflected with HTML metacharacters unencoded — check context (tag/attribute/script) before calling it XSS; plain reflection alone is not XSS.'
          : 'Marker reflected in the response. Reflection is a lead, not XSS.',
      });
    } else if (probe.value.includes('<')
      && (text.includes('&lt;') || text.includes('\\u003c')) && text.includes('b0ss')) {
      signals.push({ kind: 'reflection-encoded', detail: 'Probe reflected HTML-encoded — output encoding is doing its job here.' });
    }
  }
  if (probe.family === 'sqli') {
    if (SQL_ERROR_RE.test(text) && !SQL_ERROR_RE.test(baseText)) {
      signals.push({ kind: 'sql-error-signature', detail: 'Database error signature appeared only under the probe — error-based SQLi lead, confirm with a blind pair.' });
    }
    if (probe.id === 'sqli-boolean-true' && status === 200 && baseline.status === 200
      && Math.abs(lengthDelta) > 200) {
      signals.push({ kind: 'boolean-length-shift', detail: `Always-true condition changed response length by ${lengthDelta} vs baseline — compare with the always-false probe before concluding.` });
    }
  }
  if (probe.family === 'ssti' && text.includes('219359') && !baseText.includes('219359')) {
    signals.push({ kind: 'ssti-arithmetic-evaluated', detail: '31337*7 was evaluated to 219359 by a template engine — SSTI lead, confirm engine/context with a blind pair.' });
  }
  if (probe.family === 'traversal' && PASSWD_RE.test(text) && !PASSWD_RE.test(baseText)) {
    signals.push({ kind: 'traversal-passwd-shape', detail: 'Response contains /etc/passwd-shaped content under a traversal probe — path traversal lead.' });
  }
  if (probe.family === 'redirect') {
    const location = headers.location ?? headers.Location ?? redirectRefused?.to ?? null;
    if (location && (location === probe.value || location.endsWith(probe.value.replace(/^https?:/, '')))) {
      signals.push({
        kind: 'open-redirect-location',
        detail: `Location header points at the probe value (${location}). The out-of-scope hop was refused, never fetched.`,
      });
    }
  }
  if (!signals.length && baseline.status != null && status !== baseline.status
    && ![429, 503].includes(status)) {
    signals.push({ kind: 'status-change', detail: `Status ${baseline.status} -> ${status} under probe (weak signal on its own).` });
  }
  return signals;
}

function buildRequest(url, param, value, { location = 'query', bodyTemplate = null } = {}) {
  const target = new URL(url);
  if (location === 'query') {
    target.searchParams.set(param, value);
    return { url: target.toString(), method: 'GET', headers: {}, body: undefined };
  }
  if (location === 'json') {
    const body = { ...(bodyTemplate && typeof bodyTemplate === 'object' ? bodyTemplate : {}) };
    body[param] = value;
    return { url: target.toString(), method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }
  if (location === 'form') {
    const form = new URLSearchParams(bodyTemplate && typeof bodyTemplate === 'object' ? bodyTemplate : {});
    form.set(param, value);
    return { url: target.toString(), method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() };
  }
  throw errors.validation(`Unknown probe location: ${location} (use query, json or form)`);
}

/**
 * Run the pack against one parameter. assertScope/transport/governor
 * injectable; `capture(req, res, label)` may store evidence and return
 * a ref (baseline + signal responses only, to keep evidence lean).
 */
export async function runProbeInput({
  url, param, location = 'query', families = null, headers = {},
  bodyTemplate = null, assertScope, transport, governor = null,
  maxProbes = PROBE_LIMITS.defaultProbes, capture = null,
} = {}) {
  if (!url || !param) throw errors.validation('probe_input needs a url and a param name');
  if (typeof assertScope !== 'function') throw errors.validation('runProbeInput needs assertScope(url, method)');
  if (typeof transport !== 'function') throw errors.validation('runProbeInput needs a transport(url, opts)');
  const marker = probeMarker(url, param);
  const cap = Math.min(PROBE_LIMITS.maxProbes, Math.max(1, Number(maxProbes) || PROBE_LIMITS.defaultProbes));
  const probes = planProbes({ marker, families: families ?? undefined }).slice(0, cap);

  const send = async (value) => {
    const req = buildRequest(url, param, value, { location, bodyTemplate });
    const res = await scopeCheckedFetch(req.url, {
      method: req.method,
      headers: { 'User-Agent': 'B0SS-Hunter/1.0 (authorised security research)', ...headers, ...req.headers },
      body: req.body, assertScope, transport, governor,
      maxRedirects: 3, captureRefusedRedirect: true,
    });
    return { req, res, body: String(res.body ?? '').slice(0, 512 * 1024) };
  };

  let baseline;
  try {
    const out = await send(marker);
    baseline = { status: out.res.status, body: out.body, length: out.body.length };
    if (capture) baseline.evidenceRef = await capture(out.req, out.res, 'baseline').catch(() => null);
  } catch (err) {
    // Baseline refused (scope/governor): nothing else is sent.
    return {
      ok: false, url, param, location, marker, probesRun: 0, results: [],
      refused: String(err?.message ?? err).slice(0, 240),
      note: 'Baseline request was refused — no probes were sent.',
    };
  }

  const results = [];
  let stoppedReason = null;
  for (const probe of probes) {
    if (probe.id === 'reflect-plain') continue; // baseline already is the plain marker
    try {
      const out = await send(probe.value);
      const signals = detectSignal(probe, {
        status: out.res.status, body: out.body, headers: out.res.headers ?? {},
        redirectRefused: out.res.redirectRefused ?? null,
      }, baseline);
      const row = {
        id: probe.id, family: probe.family, status: out.res.status,
        lengthDelta: out.body.length - baseline.length,
        signals,
      };
      if (signals.length && capture) {
        row.evidenceRef = await capture(out.req, out.res, probe.id).catch(() => null);
      }
      results.push(row);
      if ([429, 503].includes(out.res.status)) {
        stoppedReason = `noise-brake: target answered ${out.res.status} — remaining probes untested`;
        break;
      }
    } catch (err) {
      const kind = err?.governorReason || err?.code === 'rate_limited' ? 'governor'
        : err?.code === 'forbidden' ? 'scope' : 'transport';
      results.push({ id: probe.id, family: probe.family, refused: kind, error: String(err?.message ?? err).slice(0, 200), signals: [] });
      if (kind === 'governor') { stoppedReason = 'noise-brake: governor denied — remaining probes untested'; break; }
      if (kind === 'scope') { stoppedReason = 'scope-refused mid-pack — remaining probes untested'; break; }
    }
  }
  const signalRows = results.filter((r) => r.signals?.length);
  return {
    ok: true, url, param, location, marker,
    baseline: { status: baseline.status, length: baseline.length, evidenceRef: baseline.evidenceRef ?? null },
    probesPlanned: probes.length, probesRun: results.length + 1,
    stoppedReason,
    signalCount: signalRows.reduce((n, r) => n + r.signals.length, 0),
    results,
    note: 'Signals are leads, not findings. Plain reflection is not XSS and an error string is not SQLi — confirm with verify_finding (bound retest + blind treatment/control).',
  };
}
