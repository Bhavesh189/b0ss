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
 * Session cookies persist per actor in sealed jars (sessionJars.js):
 * Set-Cookie is captured from every scope-checked hop, replayed under
 * domain/path/secure/expiry rules, and never crosses actors — unauth
 * never carries an auth cookie. An explicit Cookie header seeds that
 * actor's jar once (host-only); the server-rotated jar value then wins
 * over a stale pasted header until freshSession / a credential-epoch
 * change (re-login) clears the jar.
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
import { addNodeIn, canonicalizeTarget, normalizeRiskFamily, recordTestIn, withHuntGraph } from './huntGraph.js';
import {
  analyzeBody, authzSummary, blindFeederFor, cellIsFresh, ensureAuthz, errorKindFor,
  hasAuthHeaders, inferFunctionKind, normalizeAuthzActor, objectSlotFor,
  recordObservationIn, registerActorIn, stripAuthHeaders, upsertResourceIn,
} from './authzMatrix.js';
import {
  CookieJar, applyCaptureEvents, headersWithJar, loadJarsIn, saveJarsIn,
  sharedAuthCookieNames,
} from './sessionJars.js';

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

/** Matrix-safe evidence ref: no URL (it can carry the raw object id). */
function matrixEvidenceRef(ref) {
  if (!ref) return null;
  const { url, ...rest } = ref;
  return rest;
}

const STATE_CHANGING = new Set(['PUT', 'PATCH', 'DELETE']);

/**
 * Replay `request` per actor and compare against the owner/reference actor
 * (declared owner, else A, else first authenticated actor). Order is
 * owner -> unauth -> B -> other. Unauth always strips auth headers (shared
 * or per-actor). PUT/PATCH/DELETE are refused unless confirmOwnObject with
 * a declared private owner. Fresh same-epoch matrix cells short-circuit
 * with zero requests unless force. Scope refusals throw (never recorded
 * as denied); 429/503/governor/transport record error observations, leave
 * cell state unchanged and do not mark frontier cells tested.
 */
export async function runDifferential(userId, chatId, {
  request = {},
  actors = null,
  riskFamily = 'access-control',
  assertScope = null,
  transport = null,
  governor = null,
  captureEvidence = true,
  recordGraph = true,
  ignoreJsonPaths = [],
  ownerActor = null,
  sensitivity = null,
  functionKind = null,
  objectParam = null,
  confirmOwnObject = false,
  force = false,
} = {}) {
  const url = String(request.url ?? '');
  if (!url) throw errors.validation('A differential test needs a request URL');
  const method = String(request.method ?? 'GET').toUpperCase();
  const canon = canonicalizeTarget(url, { method });
  const slot = canon ? objectSlotFor(canon.pathTemplate, canon.params, objectParam) : null;
  const kind = inferFunctionKind({
    method, pathTemplate: canon?.pathTemplate ?? '/', params: canon?.params ?? [],
    objectSlot: slot, explicit: functionKind,
  });
  const warnings = [];
  if (method === 'POST' && (kind === 'object-write' || kind === 'function' || kind === 'admin-function')) {
    warnings.push(`state-changing-post:${kind} — replaying a POST ${kind} as multiple actors can mutate state; only do this on your own test objects`);
  }
  if (hasAuthHeaders(request.headers ?? {})) {
    warnings.push('shared-auth-headers: shared headers carried auth — stripped for unauth so unauth is really unauthenticated');
  }

  // Default actors: unauth+A+B when B has registered credentials in the
  // matrix, else unauth+A with a no-account-b hint (never invent B creds).
  let actorSpecs = actors;
  if (!actorSpecs?.length) {
    actorSpecs = [{ label: 'unauth' }, { label: 'A' }];
    if (recordGraph && chatId) {
      const { loadGraph } = await import('./huntGraph.js');
      const graph = await loadGraph(userId, chatId).catch(() => null);
      const b = graph ? ensureAuthz(graph).actors.B : null;
      if (b && (b.authKind === 'vault' || b.authKind === 'headers')) actorSpecs.push({ label: 'B' });
      else warnings.push('no-account-b: no registered account B credentials — testing unauth+A only; register B (vaultRef) for full A/B coverage');
    }
  }
  const seen = new Set();
  const actorList = actorSpecs.map((actor) => {
    const label = normalizeAuthzActor(actor?.label ?? actor?.actor);
    if (!label) throw errors.validation(`Unknown differential actor: ${actor?.label} (use unauth, A or B)`);
    if (label === 'admin') throw errors.validation('admin is a registry-only authz actor (expectations only) — it is never replayed as a differential/frontier/blind actor');
    if (seen.has(label)) throw errors.validation(`Duplicate differential actor label: ${label} — each actor may appear once`);
    seen.add(label);
    return {
      label,
      headers: actor.headers ?? {},
      vaultRef: actor.vaultRef ?? null,
      authKind: actor.authKind ?? (actor.vaultRef ? 'vault' : (Object.keys(actor.headers ?? {}).length ? 'headers' : null)),
      freshSession: actor.freshSession === true,
    };
  });
  if (actorList.length < 2) throw errors.validation('A differential test needs at least two actors (e.g. A and B)');

  const declaredOwner = ['A', 'B'].includes(ownerActor) ? ownerActor : null;
  const referenceLabel = declaredOwner
    ?? (seen.has('A') ? 'A' : actorList.find((a) => a.label !== 'unauth')?.label ?? actorList[0].label);
  // Owner first (reference body), then unauth, then B, then the rest.
  const order = [referenceLabel, 'unauth', 'B', 'A'].filter((l, i, all) => seen.has(l) && all.indexOf(l) === i);
  const orderedActors = order.map((l) => actorList.find((a) => a.label === l));

  // Preflight in one locked graph write: register credential provenance,
  // upsert/declare the resource, enforce the state-changing guard against
  // declared state, and check the fresh-cell cache.
  let resourceKey = null;
  let cached = null;
  let jars = null; // per-actor session jars (in-memory; sealed at rest)
  if (recordGraph && chatId) {
    const pre = await withHuntGraph(userId, chatId, (graph) => {
      for (const actor of actorList) {
        registerActorIn(graph, {
          label: actor.label, vaultRef: actor.vaultRef,
          authKind: actor.label === 'unauth' ? 'none' : actor.authKind,
          host: canon?.host ?? null,
        });
      }
      const resource = upsertResourceIn(graph, {
        url, method, ownerActor, sensitivity, functionKind, objectParam,
        source: 'differential',
      });
      if (!resource) {
        const loaded = loadJarsIn(ensureAuthz(graph));
        return { resourceKey: null, cached: null, jars: loaded };
      }
      const guardOk = confirmOwnObject === true && resource.declared
        && resource.sensitivity === 'private'
        && (resource.ownerActor === 'A' || resource.ownerActor === 'B');
      if (STATE_CHANGING.has(method) && !guardOk) {
        throw errors.validation(
          `${method} differential replay is refused: state-changing methods need confirmOwnObject=true plus a declared private owner (ownerActor A/B + sensitivity private) for your own test object. Declare it via differential_test ownerActor/sensitivity or authz_matrix declare first.`,
        );
      }
      let hit = null;
      if (!force && !actorList.some((a) => a.freshSession)) {
        const authz = ensureAuthz(graph);
        const cells = orderedActors.map((a) => authz.cells[`${resource.key}|${a.label}`]);
        if (cells.every((c) => cellIsFresh(graph, c))) {
          hit = {
            resource: { key: resource.key, host: resource.host, pathTemplate: resource.pathTemplate, method: resource.method, functionKind: resource.functionKind, ownerActor: resource.ownerActor, sensitivity: resource.sensitivity, expected: resource.expected },
            cells: cells.map((c) => {
              const obs = c.observations[c.observations.length - 1];
              return { actor: c.actor, state: c.state, status: obs?.status ?? null, bodyLength: obs?.bodyLength ?? 0, dataSameAsOwner: obs?.dataSameAsOwner ?? false, evidenceRef: obs?.evidenceRef ?? null, at: obs?.at ?? null };
            }),
            summary: authzSummary(graph),
          };
        }
      }
      // Session jars: epoch-synced load (re-login clears), explicit
      // Cookie headers seed A/B once, freshSession clears + reseeds.
      const authz = ensureAuthz(graph);
      const loaded = loadJarsIn(authz);
      for (const actor of actorList) {
        if (actor.freshSession) loaded[actor.label].clear();
        const explicitCookie = Object.entries(actor.headers ?? {})
          .find(([k]) => k.toLowerCase() === 'cookie')?.[1]
          ?? Object.entries(request.headers ?? {})
            .find(([k]) => k.toLowerCase() === 'cookie')?.[1];
        if (explicitCookie && actor.label !== 'unauth') {
          loaded[actor.label].seedFromCookieHeader(url, explicitCookie);
        }
      }
      saveJarsIn(authz, loaded);
      return { resourceKey: resource.key, cached: hit, jars: loaded };
    });
    resourceKey = pre.resourceKey;
    cached = pre.cached;
    jars = pre.jars;
  } else if (STATE_CHANGING.has(method)) {
    const guardOk = confirmOwnObject === true && sensitivity === 'private' && declaredOwner;
    if (!guardOk) {
      throw errors.validation(`${method} differential replay is refused without confirmOwnObject=true and a declared private owner (ownerActor + sensitivity private).`);
    }
  }

  if (cached) {
    const results = cached.cells.map((c) => ({
      label: c.actor, status: c.status, finalUrl: null, bodyLength: c.bodyLength,
      evidenceRef: c.evidenceRef, error: null, cached: true, authzState: c.state,
    }));
    const comparisons = cached.cells.filter((c) => c.actor !== referenceLabel)
      .map((c) => ({ reference: referenceLabel, other: c.actor, dataSame: c.dataSameAsOwner, statusSame: c.status === cached.cells.find((x) => x.actor === referenceLabel)?.status, cached: true }));
    return {
      request: { method, url }, riskFamily: normalizeRiskFamily(riskFamily) ?? 'access-control',
      reference: referenceLabel, results, comparisons,
      hints: hintsFor(comparisons, results),
      evidenceRefs: results.map((r) => r.evidenceRef).filter(Boolean),
      warnings, cached: true, requestsMade: 0,
      sessions: jars ? Object.values(jars).map((j) => j.summary()) : [],
      authz: { resourceKey, resource: cached.resource, cells: cached.cells, summary: cached.summary, unverified: true },
    };
  }

  let scopeCheck = assertScope;
  let send = transport;
  if (!scopeCheck || !send) {
    const scope = await import('./scope.js');
    scopeCheck ??= (target, hopMethod) => scope.assertInScope(userId, target, { chatId, method: hopMethod ?? method });
    send ??= (target, opts) => scope.rawHttpTransport(target, opts);
  }
  if (!jars) {
    jars = Object.fromEntries(['unauth', 'A', 'B'].map((label) => [label, new CookieJar(label)]));
    for (const actor of actorList) {
      const explicitCookie = Object.entries(actor.headers ?? {})
        .find(([k]) => k.toLowerCase() === 'cookie')?.[1]
        ?? Object.entries(request.headers ?? {})
          .find(([k]) => k.toLowerCase() === 'cookie')?.[1];
      if (explicitCookie && actor.label !== 'unauth') {
        jars[actor.label].seedFromCookieHeader(url, explicitCookie);
      }
    }
  }
  const sharedAuth = sharedAuthCookieNames(jars);
  if (sharedAuth.length) {
    warnings.push(`shared-session: A and B jars hold the same auth cookie value (${sharedAuth.join(', ')}) — they may be the same session; differential results are meaningless until B logs in separately (freshSession)`);
  }
  const captureEvents = { unauth: [], A: [], B: [] };
  const captureLive = { unauth: { stored: [], deleted: [], refused: [] }, A: { stored: [], deleted: [], refused: [] }, B: { stored: [], deleted: [], refused: [] } };
  const activeGovernor = governor ?? new NoiseGovernor();
  const family = normalizeRiskFamily(riskFamily) ?? 'access-control';

  const results = [];
  let scopeError = null;
  for (const actor of orderedActors) {
    let headers = { ...(request.headers ?? {}), ...actor.headers };
    if (actor.label === 'unauth') headers = stripAuthHeaders(headers);
    // The jar owns the Cookie header from here: explicit cookies entered
    // via the host-only seed, so nothing pasted can leak cross-host.
    const jar = jars[actor.label];
    const sentCookieNames = new Set();
    let firstHopHeaders = null;
    try {
      const res = await scopeCheckedFetch(url, {
        method, headers, body: request.body,
        assertScope: scopeCheck, transport: send, governor: activeGovernor,
        backoffStatuses: [429, 503],
        headersForHop: (hopUrl, hopHeaders) => {
          for (const name of jar.cookieNamesFor(hopUrl)) sentCookieNames.add(name);
          const out = headersWithJar(jar, hopUrl, hopHeaders);
          if (!firstHopHeaders) firstHopHeaders = out;
          return out;
        },
        onHopResponse: (hopUrl, hopRes) => {
          // Hop already passed assertScope inside scopeCheckedFetch.
          captureEvents[actor.label].push({ url: hopUrl, headers: hopRes?.headers ?? {} });
          // Apply immediately so a login redirect's next hop already
          // carries the rotated session cookie (browser behaviour).
          const applied = applyCaptureEvents(jars, actor.label,
            [{ url: hopUrl, headers: hopRes?.headers ?? {} }]);
          captureLive[actor.label].stored.push(...applied.stored);
          captureLive[actor.label].deleted.push(...applied.deleted);
          captureLive[actor.label].refused.push(...applied.refused);
        },
      });
      headers = firstHopHeaders ?? headersWithJar(jar, url, headers);
      const body = bodyTextOf(res);
      const ref = captureEvidence
        ? await captureHttpEvidence(userId, chatId, {
            request: { method, url, headers, body: request.body ?? '' },
            response: { status: res.status, headers: res.headers, body },
            tool: 'differential', actor: actor.label,
          })
        : null;
      const errorKind = errorKindFor(null, res.status);
      results.push({
        label: actor.label, status: res.status, finalUrl: res.finalUrl,
        bodyLength: body.length, body, evidenceRef: ref, error: null,
        errorKind,
        session: {
          sentCookieNames: [...sentCookieNames],
          jarCookies: jar.summary().cookies,
          jarCookieNames: jar.summary().names,
        },
      });
    } catch (err) {
      const errorKind = errorKindFor(err);
      results.push({
        label: actor.label, status: null, finalUrl: null, bodyLength: 0, body: '',
        evidenceRef: null, error: String(err?.message ?? err).slice(0, 300), errorKind,
      });
      if (errorKind === 'scope') { scopeError = err; break; }
    }
  }

  const reference = results.find((r) => r.label === referenceLabel) ?? results[0];
  const comparisons = results
    .filter((r) => r !== reference)
    .map((r) => ({ reference: reference.label, other: r.label, ...compareResponses(reference, r, { ignoreJsonPaths }) }));
  const hints = hintsFor(comparisons, results);
  const cmpByActor = Object.fromEntries(comparisons.map((c) => [c.other, c]));

  // Capture summary (names/reasons only) from the in-memory application;
  // persistence below re-applies events onto the stored jars.
  const captureSummary = {};
  for (const actor of orderedActors) {
    const live = captureLive[actor.label];
    captureSummary[actor.label] = {
      stored: [...new Set(live.stored)], deleted: [...new Set(live.deleted)], refused: live.refused,
    };
  }
  let authzOut = null;
  if (recordGraph && chatId) {
    authzOut = await withHuntGraph(userId, chatId, (graph) => {
      // Persist session jars: reload stored jars (epoch-synced — a
      // credential change mid-run drops this run's captures), then
      // re-apply the scope-checked hop events in order.
      const authz = ensureAuthz(graph);
      const storedJars = loadJarsIn(authz);
      for (const actor of orderedActors) {
        if (storedJars[actor.label].epoch === jars[actor.label].epoch) {
          captureSummary[actor.label] = applyCaptureEvents(
            storedJars, actor.label, captureEvents[actor.label]);
        } else {
          captureSummary[actor.label] = { stored: [], deleted: [], refused: [{ name: null, reason: 'epoch-changed' }] };
        }
      }
      saveJarsIn(authz, storedJars);
      jars = storedJars;
      const resource = resourceKey
        ? ensureAuthz(graph).resources[resourceKey]
        : upsertResourceIn(graph, { url, method, ownerActor, sensitivity, functionKind, objectParam, source: 'differential' });
      const cells = [];
      for (const result of results) {
        // Frontier: access-control tested only on a real answer — error
        // statuses (429/503/governor/transport/scope) never mark tested.
        if (!result.error && !result.errorKind) {
          recordTestIn(graph, {
            asset: url, method, riskFamily: family, actor: result.label,
            outcome: `differential:${result.status}`, tool: 'differential',
          });
        }
        if (resource) {
          const dataSame = result.label === reference.label
            ? false : Boolean(cmpByActor[result.label]?.dataSame);
          const analysis = analyzeBody({
            body: result.body, status: result.status, finalUrl: result.finalUrl,
            dataSameAsOwner: dataSame, sensitivity: resource.effectiveSensitivity ?? resource.sensitivity,
          });
          const cell = recordObservationIn(graph, resource.key, result.label, {
            status: result.status, finalPathTemplate: analysis.finalPathTemplate,
            bodyLength: analysis.bodyLength, bodyHash: analysis.bodyHash,
            dataClass: result.label === reference.label && result.status >= 200 && result.status < 300 && analysis.dataClass === 'own'
              ? 'owner' : analysis.dataClass,
            dataSameAsOwner: dataSame,
            sensitiveFieldNames: analysis.sensitiveFieldNames,
            fieldPaths: analysis.fieldPaths,
            evidenceRef: matrixEvidenceRef(result.evidenceRef),
            tool: 'differential', errorKind: result.errorKind,
          });
          if (cell) cells.push({ actor: result.label, state: cell.state, status: result.status, errorKind: result.errorKind });
        }
      }
      if (hints.length) {
        addNodeIn(graph, {
          kind: 'fact',
          text: `Differential ${method} ${canon ? `${canon.host}${canon.pathTemplate}` : 'target'}: ${hints.map((h) => h.kind).join(', ')} (hint only — needs retest)`,
          anchors: [url],
          source: 'differential',
          provenance: { actors: actorList.map((a) => a.label), riskFamily: family },
        });
      }
      const summary = authzSummary(graph);
      const feeders = resource
        ? cells.filter((c) => c.state === 'leak' || c.state === 'suspected')
            .map((c) => blindFeederFor(graph, resource.key, c.actor))
        : [];
      return {
        resourceKey: resource?.key ?? null,
        resource: resource ? {
          key: resource.key, host: resource.host, pathTemplate: resource.pathTemplate,
          method: resource.method, functionKind: resource.functionKind,
          ownerActor: resource.ownerActor, sensitivity: resource.sensitivity,
          expected: resource.expected,
        } : null,
        cells, summary, blindFeeders: feeders, unverified: true,
      };
    }).catch(() => null);
  }

  for (const [label, summary] of Object.entries(captureSummary)) {
    for (const refused of summary.refused ?? []) {
      if (refused.reason === 'unauth-auth-cookie' || refused.reason === 'matches-auth-session-value') {
        warnings.push(`session-jar: ${label} jar refused auth cookie ${refused.name ?? ''} (${refused.reason}) — unauth stays unauthenticated; label the login as A or B to keep its session`);
      }
    }
  }
  const sharedAfter = sharedAuthCookieNames(jars);
  if (sharedAfter.length && !sharedAuth.length) {
    warnings.push(`shared-session: A and B jars now hold the same auth cookie value (${sharedAfter.join(', ')}) — B may have logged in as A; re-login B with freshSession`);
  }

  // Scope refusal throws — it is not a denied cell and not a hint.
  if (scopeError) throw scopeError;

  return {
    request: { method, url },
    riskFamily: family,
    reference: reference.label,
    results: results.map(({ body, ...rest }) => rest),
    comparisons,
    hints,
    evidenceRefs: results.map((r) => r.evidenceRef).filter(Boolean),
    warnings,
    cached: false,
    requestsMade: results.length,
    sessions: Object.values(jars).map((j) => j.summary()),
    sessionCapture: captureSummary,
    ...(authzOut ? { authz: authzOut } : {}),
  };
}
