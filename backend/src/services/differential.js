/**
 * A/B differential testing — the same request as unauth / account A /
 * account B, compared in code (architecture upgrade).
 *
 * Broken access control is invisible in a single response: it shows up when
 * B (or nobody) gets what only A should get. This helper replays one bound
 * request per actor through the scope-checked, governor-aware fetch, captures
 * redacted evidence for each actor, diffs status/body/JSON fields, records
 * the frontier cells as tested, and returns HINTS — never a finding. A hint
 * becomes a finding only via the evidence gate (evidence.js) after a retest.
 *
 * Actor credentials (headers) are used for the replay and then dropped:
 * evidence capture redacts them, and the return value carries labels only.
 *
 * Integration contract for the agent loop (worker 2):
 *   const out = await runDifferential(userId, chatId, {
 *     request: { method, url, headers, body },
 *     actors: [{ label: 'unauth' }, { label: 'A', headers }, { label: 'B', headers }],
 *     riskFamily: 'access-control',
 *   });
 * assertScope/transport/governor are injectable; defaults use scope.js.
 */
import { errors } from '../lib/errors.js';
import { scopeCheckedFetch, NoiseGovernor } from './brakes.js';
import { captureHttpEvidence, redactBody } from './evidence.js';
import { addNodeIn, normalizeActor, normalizeRiskFamily, recordTestIn, withHuntGraph } from './huntGraph.js';

const SENSITIVE_KEY_RE = /(password|secret|token|api[_-]?key|authorization|cookie|session|otp)/i;
const VOLATILE_KEY_RE = /^(timestamp|time|date|request[_-]?id|trace[_-]?id|nonce|csrf.*|.*_at)$/i;

function bodyTextOf(res) {
  if (typeof res?.body === 'string') return res.body;
  if (Buffer.isBuffer(res?.body)) return res.body.toString('utf8');
  if (typeof res?.text === 'string') return res.text;
  if (typeof res?.text === 'function') return res.text();
  return '';
}

function tryJson(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function safeValue(value) {
  if (typeof value === 'string') return redactBody(value).slice(0, 200);
  if (value && typeof value === 'object') return Array.isArray(value) ? `[array:${value.length}]` : '[object]';
  return value;
}

/**
 * Recursive JSON diff, capped. Volatile keys (timestamps, request ids) and
 * caller-ignored paths are skipped so "same object, fresh timestamp" does
 * not read as a difference. Sensitive values are redacted in the output.
 */
export function diffJson(a, b, { path = '', ignorePaths = [], maxDiffs = 50, depth = 0, out = [] } = {}) {
  if (out.length >= maxDiffs || depth > 8) return out;
  if (ignorePaths.includes(path)) return out;
  if (Object.is(a, b)) return out;
  const aObj = a && typeof a === 'object';
  const bObj = b && typeof b === 'object';
  if (!aObj || !bObj || Array.isArray(a) !== Array.isArray(b)) {
    out.push({ path: path || '(root)', a: safeValue(a), b: safeValue(b) });
    return out;
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  for (const key of keys) {
    if (out.length >= maxDiffs) break;
    const childPath = Array.isArray(a) ? `${path}[${key}]` : path ? `${path}.${key}` : key;
    if (VOLATILE_KEY_RE.test(key) || ignorePaths.includes(childPath)) continue;
    if (SENSITIVE_KEY_RE.test(key)) {
      if (!Object.is(a[key], b[key])) out.push({ path: childPath, a: '[redacted]', b: '[redacted]' });
      continue;
    }
    if (!(key in a) || !(key in b)) {
      out.push({
        path: childPath,
        a: key in a ? (SENSITIVE_KEY_RE.test(key) ? '[redacted]' : safeValue(a[key])) : '(absent)',
        b: key in b ? (SENSITIVE_KEY_RE.test(key) ? '[redacted]' : safeValue(b[key])) : '(absent)',
      });
      continue;
    }
    diffJson(a[key], b[key], { path: childPath, ignorePaths, maxDiffs, depth: depth + 1, out });
  }
  return out;
}

/** Compare two responses: status, body identity, JSON field diffs, length. */
export function compareResponses(a, b, { ignoreJsonPaths = [] } = {}) {
  const aBody = bodyTextOf(a);
  const bBody = bodyTextOf(b);
  const aJson = tryJson(aBody);
  const bJson = tryJson(bBody);
  const jsonDiffs = aJson && bJson ? diffJson(aJson, bJson, { ignorePaths: ignoreJsonPaths }) : null;
  return {
    statusA: a?.status ?? null,
    statusB: b?.status ?? null,
    statusSame: (a?.status ?? null) === (b?.status ?? null),
    bodySame: aBody === bBody,
    lengthA: aBody.length,
    lengthB: bBody.length,
    lengthDelta: bBody.length - aBody.length,
    jsonCompared: Boolean(aJson && bJson),
    jsonDiffs,
    // "Effectively the same data" — identical, or JSON-equal modulo volatile keys.
    dataSame: aBody === bBody || (jsonDiffs !== null && jsonDiffs.length === 0),
  };
}

function hintsFor(comparisons, results) {
  const hints = [];
  const byLabel = Object.fromEntries(results.map((r) => [r.label, r]));
  for (const cmp of comparisons) {
    const other = byLabel[cmp.other];
    if (!other || other.error) continue;
    const otherOk = other.status >= 200 && other.status < 300;
    if (cmp.other === 'unauth' && otherOk && cmp.dataSame) {
      hints.push({
        kind: 'unauthenticated-access',
        detail: 'Unauthenticated request returned the same data as the authenticated one. Verify the data is meant to be private, then retest before claiming a finding.',
      });
    } else if (cmp.other === 'B' && otherOk && cmp.dataSame) {
      hints.push({
        kind: 'possible-broken-access-control',
        detail: 'Account B received the same data as account A for this request. Confirm the object belongs to A and is not shared/public, then retest before claiming a finding.',
      });
    } else if (otherOk && cmp.statusSame && !cmp.dataSame) {
      hints.push({
        kind: 'both-actors-succeeded-different-data',
        detail: `Both A and ${cmp.other} succeeded with different data — expected for own-data endpoints, suspicious for a specific object id. Check whose data ${cmp.other} received.`,
      });
    }
  }
  return hints;
}

/**
 * Replay `request` as each actor and compare against the reference actor
 * ('A' when present, else the first actor). Sequential on purpose: one hunt,
 * one target, no burst (governor also applies per hop).
 */
export async function runDifferential(userId, chatId, {
  request = {},
  actors = [{ label: 'unauth' }, { label: 'A' }, { label: 'B' }],
  riskFamily = 'access-control',
  assertScope = null,
  transport = null,
  governor = null,
  captureEvidence = true,
  recordGraph = true,
  ignoreJsonPaths = [],
} = {}) {
  const url = String(request.url ?? '');
  if (!url) throw errors.validation('A differential test needs a request URL');
  const actorList = (actors ?? []).map((actor) => {
    const label = normalizeActor(actor?.label ?? actor?.actor);
    if (!label) throw errors.validation(`Unknown differential actor: ${actor?.label} (use unauth, A or B)`);
    return { label, headers: actor.headers ?? {} };
  });
  if (actorList.length < 2) throw errors.validation('A differential test needs at least two actors (e.g. A and B)');

  let scopeCheck = assertScope;
  let send = transport;
  if (!scopeCheck || !send) {
    const scope = await import('./scope.js');
    scopeCheck ??= (target) => scope.assertInScope(userId, target, { chatId });
    // No-redirect raw transport (TRACE-safe): scopeCheckedFetch owns hops +
    // scope per hop; the SSRF guard applies inside rawHttpTransport.
    send ??= (target, opts) => scope.rawHttpTransport(target, opts);
  }
  const activeGovernor = governor ?? new NoiseGovernor();
  const family = normalizeRiskFamily(riskFamily) ?? 'access-control';
  const method = String(request.method ?? 'GET').toUpperCase();

  const results = [];
  for (const actor of actorList) {
    const headers = { ...(request.headers ?? {}), ...actor.headers };
    try {
      const res = await scopeCheckedFetch(url, {
        method, headers, body: request.body,
        assertScope: scopeCheck, transport: send, governor: activeGovernor,
        // A 403 for unauth/B is the expected authz answer here, not a WAF
        // block — only rate-limit signals brake the remaining actors.
        backoffStatuses: [429, 503],
      });
      const body = bodyTextOf(res);
      const ref = captureEvidence
        ? await captureHttpEvidence(userId, chatId, {
            request: { method, url, headers, body: request.body ?? '' },
            response: { status: res.status, headers: res.headers, body },
            tool: 'differential', actor: actor.label,
          })
        : null;
      results.push({
        label: actor.label, status: res.status, finalUrl: res.finalUrl,
        bodyLength: body.length, body, evidenceRef: ref, error: null,
      });
    } catch (err) {
      results.push({
        label: actor.label, status: null, finalUrl: null, bodyLength: 0, body: '',
        evidenceRef: null, error: String(err?.message ?? err).slice(0, 300),
      });
    }
  }

  const reference = results.find((r) => r.label === 'A') ?? results[0];
  const comparisons = results
    .filter((r) => r !== reference)
    .map((r) => ({ reference: reference.label, other: r.label, ...compareResponses(reference, r, { ignoreJsonPaths }) }));
  const hints = hintsFor(comparisons, results);

  if (recordGraph) {
    // One locked graph write for all actors + the hint fact (1 GB VM: batch).
    await withHuntGraph(userId, chatId, (graph) => {
      for (const result of results) {
        if (result.error) continue;
        recordTestIn(graph, {
          asset: url, method, riskFamily: family, actor: result.label,
          outcome: `differential:${result.status}`, tool: 'differential',
        });
      }
      if (hints.length) {
        addNodeIn(graph, {
          kind: 'fact',
          text: `Differential ${method} ${url}: ${hints.map((h) => h.kind).join(', ')} (hint only — needs retest)`,
          anchors: [url],
          source: 'differential',
          provenance: { actors: actorList.map((a) => a.label), riskFamily: family },
        });
      }
    }).catch(() => null);
  }

  return {
    request: { method, url },
    riskFamily: family,
    reference: reference.label,
    // Bodies are evidence, not return payload: lengths + refs only.
    results: results.map(({ body, ...rest }) => rest),
    comparisons,
    hints,
    evidenceRefs: results.map((r) => r.evidenceRef).filter(Boolean),
  };
}
