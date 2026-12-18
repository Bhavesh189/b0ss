/**
 * JS/API discovery (non-stop cycle, original B0SS code).
 *
 * analyze_js already lists raw endpoint strings; this layer turns them
 * into a deduplicated API surface a hunter can plan against:
 *
 *  1. Template normalisation — `/api/users/123`, `/api/users/${id}` and
 *     `/api/users/:id` collapse to ONE template `/api/users/{id}` with
 *     named slots, so coverage/dedup stop counting the same route N
 *     times and object-id slots are visible for A/B testing.
 *  2. Source-map reading — a same-scope `.map` is parsed for its source
 *     file list and (bounded) endpoint templates inside sourcesContent.
 *     Source text itself is never returned; only templates + file names.
 *  3. OpenAPI / GraphQL discovery — a short, fixed candidate list of
 *     well-known spec locations on the SAME origin, plus a read-only
 *     GraphQL introspection query. Operations/fields are extracted in
 *     code; a spec that lists other servers is reported, never followed.
 *
 * Brakes (non-negotiable): every request goes through
 * brakes.scopeCheckedFetch — scope is asserted before the first hop AND
 * every redirect hop, so a redirect out of scope is refused before it
 * is fetched. Candidates are same-origin paths only, the request count
 * is hard-capped, requests are sequential, and the shared noise
 * governor applies per hop. Nothing here authenticates, and a
 * discovered operation is a LEAD, never a finding.
 */
import { errors } from '../lib/errors.js';
import { scopeCheckedFetch } from './brakes.js';
import { extractJsArtefacts } from './recon.js';

export const DISCOVERY_LIMITS = Object.freeze({
  maxRequests: 20, defaultRequests: 12, maxTemplates: 120,
  maxOperations: 200, maxSources: 60, bodyChars: 1024 * 1024,
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLOT_RE = /^\$\{([^}]{1,60})\}$|^\{([^}]{1,60})\}$|^:([A-Za-z_][A-Za-z0-9_]{0,40})$/;

function slotName(raw, fallback) {
  const clean = String(raw ?? '').replace(/[^A-Za-z0-9_]/g, ' ').trim().split(/\s+/).pop() ?? '';
  return /^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(clean) ? clean : fallback;
}

/** One path segment -> { text, slot|null }. Ids become named slots. */
function normalizeSegment(segment, index, segments) {
  const decoded = (() => { try { return decodeURIComponent(segment); } catch { return segment; } })();
  const slot = decoded.match(SLOT_RE);
  if (slot) {
    const name = slotName(slot[1] ?? slot[2] ?? slot[3], 'id');
    return { text: `{${name}}`, slot: { name, kind: 'declared', position: index } };
  }
  // Template literal glued to text: `user-${id}` / `${id}.json`.
  if (decoded.includes('${')) {
    const names = [...decoded.matchAll(/\$\{([^}]{1,60})\}/g)].map((m) => slotName(m[1], 'id'));
    return {
      text: decoded.replace(/\$\{[^}]{1,60}\}/g, (m) => `{${slotName(m.slice(2, -1), 'id')}}`),
      slot: { name: names[0] ?? 'id', kind: 'declared', position: index },
    };
  }
  const prev = segments[index - 1] ?? '';
  const singular = prev.replace(/s$/i, '').replace(/[^A-Za-z0-9_]/g, '') || 'id';
  if (/^\d{1,18}$/.test(decoded)) {
    const name = /^[A-Za-z_]/.test(singular) ? `${singular}Id` : 'id';
    return { text: `{${name}}`, slot: { name, kind: 'numeric-id', position: index } };
  }
  if (UUID_RE.test(decoded)) return { text: '{uuid}', slot: { name: 'uuid', kind: 'uuid', position: index } };
  if (/^[0-9a-f]{24,64}$/i.test(decoded)) return { text: '{hexId}', slot: { name: 'hexId', kind: 'hex-id', position: index } };
  if (/^[A-Za-z0-9_-]{32,}$/.test(decoded) && /\d/.test(decoded) && /[A-Za-z]/.test(decoded)) {
    return { text: '{token}', slot: { name: 'token', kind: 'opaque', position: index } };
  }
  return { text: decoded, slot: null };
}

/**
 * Normalise one endpoint-ish string to a route template.
 * Query VALUES are dropped (they can carry ids/tokens); query KEYS are
 * kept sorted. Returns null for non-path junk (data:, mailto:, bare
 * words). Absolute URLs keep only their path — host handling is the
 * caller's scope job, and templates must never smuggle a host in.
 */
export function normalizeEndpointTemplate(raw) {
  let value = String(raw ?? '').trim().replace(/^['"`]|['"`]$/g, '');
  if (!value || /^(data|mailto|tel|javascript|blob):/i.test(value)) return null;
  let queryKeys = [];
  const qIndex = value.indexOf('?');
  if (qIndex >= 0) {
    queryKeys = [...new Set(value.slice(qIndex + 1).split('#')[0].split('&')
      .map((kv) => kv.split('=')[0].trim()).filter((k) => /^[A-Za-z_][A-Za-z0-9_.\[\]-]{0,60}$/.test(k)))].sort();
    value = value.slice(0, qIndex);
  }
  value = value.split('#')[0];
  if (/^https?:\/\//i.test(value)) {
    try { value = new URL(value).pathname; } catch { return null; }
  } else if (value.startsWith('//')) {
    try { value = new URL(`https:${value}`).pathname; } catch { return null; }
  }
  if (!value.startsWith('/')) {
    // Relative api-ish path (`api/users/${id}`) is still a template.
    if (!/^(api|v\d+|graphql|auth|users|account|admin)\//.test(value)) return null;
    value = `/${value}`;
  }
  const rawSegments = value.split('/').filter((s) => s !== '');
  if (!rawSegments.length || rawSegments.length > 14) return null;
  const slots = [];
  const segments = rawSegments.map((segment, i) => {
    const out = normalizeSegment(segment, i, rawSegments);
    if (out.slot) slots.push(out.slot);
    return out.text;
  });
  const template = `/${segments.join('/')}`;
  if (template.length > 240) return null;
  return { template, slots, queryKeys };
}

/** Endpoint templates from JS/HTML text (template literals included). */
export function extractEndpointTemplates(text, { max = DISCOVERY_LIMITS.maxTemplates } = {}) {
  const src = String(text ?? '').slice(0, DISCOVERY_LIMITS.bodyChars);
  const found = new Map();
  const add = (raw, via) => {
    const norm = normalizeEndpointTemplate(raw);
    if (!norm || found.has(norm.template)) return;
    found.set(norm.template, { ...norm, via });
  };
  for (const e of extractJsArtefacts(src).endpoints) add(e.value, 'js-string');
  // Template literals / concatenations the plain string scan misses:
  // fetch(`/api/users/${id}/orders`), '/api/users/' + id + '/orders'
  for (const m of src.matchAll(/[`'"](\/(?:api|v\d+|graphql|auth|users|account|admin|orders|billing|payments|search|upload|files)[^`'"\s]{0,160})[`'"]/g)) {
    add(m[1], 'template-literal');
  }
  for (const m of src.matchAll(/['"`](\/[A-Za-z0-9_.\/-]{1,120})['"`]\s*\+\s*([A-Za-z_$][A-Za-z0-9_$.]{0,40})/g)) {
    add(`${m[1].replace(/\/?$/, '/')}\${${m[2]}}`, 'concatenation');
  }
  return [...found.values()].sort((a, b) => a.template.localeCompare(b.template)).slice(0, max);
}

/**
 * Parse a source map: source file names + endpoint templates found in
 * sourcesContent. The source text itself is never returned (it is the
 * target's code, potentially huge, and templates are what planning
 * needs). Returns null when the body is not a source map.
 */
export function parseSourceMap(body) {
  let doc;
  try { doc = JSON.parse(String(body ?? '').slice(0, DISCOVERY_LIMITS.bodyChars)); } catch { return null; }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.sources)) return null;
  const sources = doc.sources
    .map((s) => String(s ?? '').replace(/^[a-z]+:\/\//i, '').slice(0, 200))
    .filter(Boolean).slice(0, DISCOVERY_LIMITS.maxSources);
  const contents = Array.isArray(doc.sourcesContent) ? doc.sourcesContent : [];
  const templates = new Map();
  let withContent = 0;
  for (const content of contents.slice(0, DISCOVERY_LIMITS.maxSources)) {
    if (typeof content !== 'string' || !content) continue;
    withContent += 1;
    for (const t of extractEndpointTemplates(content)) {
      if (!templates.has(t.template)) templates.set(t.template, { ...t, via: 'sourcemap' });
    }
  }
  return {
    version: Number(doc.version) || null,
    file: typeof doc.file === 'string' ? doc.file.slice(0, 200) : null,
    sources, sourceCount: doc.sources.length, sourcesWithContent: withContent,
    templates: [...templates.values()].slice(0, DISCOVERY_LIMITS.maxTemplates),
  };
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

/** OpenAPI 3 / Swagger 2 document -> operations. Null when not a spec. */
export function parseOpenApi(body) {
  let doc;
  try { doc = typeof body === 'string' ? JSON.parse(body.slice(0, DISCOVERY_LIMITS.bodyChars)) : body; } catch { return null; }
  if (!doc || typeof doc !== 'object' || !doc.paths || typeof doc.paths !== 'object') return null;
  if (!doc.openapi && !doc.swagger) return null;
  const operations = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    if (!item || typeof item !== 'object') continue;
    const norm = normalizeEndpointTemplate(path);
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!op || typeof op !== 'object') continue;
      const params = [...(Array.isArray(item.parameters) ? item.parameters : []),
        ...(Array.isArray(op.parameters) ? op.parameters : [])]
        .map((p) => (p && typeof p === 'object'
          ? { name: String(p.name ?? '').slice(0, 60), in: String(p.in ?? '').slice(0, 20), required: Boolean(p.required) }
          : null)).filter((p) => p?.name).slice(0, 30);
      operations.push({
        method: method.toUpperCase(),
        path: String(path).slice(0, 240),
        template: norm?.template ?? String(path).slice(0, 240),
        slots: norm?.slots ?? [],
        operationId: typeof op.operationId === 'string' ? op.operationId.slice(0, 80) : null,
        summary: typeof op.summary === 'string' ? op.summary.slice(0, 160) : null,
        parameters: params,
        secured: Array.isArray(op.security) ? op.security.length > 0 : undefined,
        deprecated: Boolean(op.deprecated),
      });
      if (operations.length >= DISCOVERY_LIMITS.maxOperations) break;
    }
    if (operations.length >= DISCOVERY_LIMITS.maxOperations) break;
  }
  const servers = (Array.isArray(doc.servers) ? doc.servers : [])
    .map((s) => String(s?.url ?? '').slice(0, 200)).filter(Boolean).slice(0, 10);
  if (doc.host) servers.push(`${(doc.schemes?.[0] ?? 'https')}://${doc.host}${doc.basePath ?? ''}`.slice(0, 200));
  return {
    kind: doc.openapi ? `openapi-${String(doc.openapi).slice(0, 12)}` : `swagger-${String(doc.swagger).slice(0, 12)}`,
    title: String(doc.info?.title ?? '').slice(0, 160) || null,
    version: String(doc.info?.version ?? '').slice(0, 40) || null,
    servers, operations,
    operationCount: operations.length,
    // Spec-declared servers are reported for the hunter to scope-check
    // explicitly — discovery never fetches them on its own.
    serversFollowed: false,
  };
}

const INTROSPECTION_QUERY = 'query{__schema{queryType{name} mutationType{name} '
  + 'types{name kind fields{name args{name type{name kind ofType{name kind}}}}}}}';

/** GraphQL introspection response -> query/mutation fields. */
export function parseGraphqlIntrospection(body) {
  let doc;
  try { doc = typeof body === 'string' ? JSON.parse(body.slice(0, DISCOVERY_LIMITS.bodyChars)) : body; } catch { return null; }
  const schema = doc?.data?.__schema;
  if (!schema || !Array.isArray(schema.types)) return null;
  const typeName = (t) => (t?.name ?? (t?.ofType ? typeName(t.ofType) : null));
  const fieldsOf = (rootName) => {
    const root = schema.types.find((t) => t?.name === rootName);
    if (!root || !Array.isArray(root.fields)) return [];
    return root.fields.slice(0, 100).map((f) => ({
      name: String(f?.name ?? '').slice(0, 80),
      args: (Array.isArray(f?.args) ? f.args : []).slice(0, 20)
        .map((a) => ({ name: String(a?.name ?? '').slice(0, 60), type: typeName(a?.type) })),
    })).filter((f) => f.name);
  };
  const queries = fieldsOf(schema.queryType?.name);
  const mutations = fieldsOf(schema.mutationType?.name);
  return {
    queryType: schema.queryType?.name ?? null,
    mutationType: schema.mutationType?.name ?? null,
    queries, mutations,
    typeCount: schema.types.filter((t) => !String(t?.name ?? '').startsWith('__')).length,
    introspectionEnabled: true,
  };
}

/** Fixed same-origin candidate paths. Order = most specific first. */
export const SPEC_CANDIDATES = Object.freeze([
  '/openapi.json', '/api/openapi.json', '/swagger.json', '/api/swagger.json',
  '/v3/api-docs', '/api-docs', '/.well-known/openapi.json',
]);
export const GRAPHQL_CANDIDATES = Object.freeze(['/graphql', '/api/graphql']);

/**
 * Discover the API surface of ONE in-scope URL.
 * - `url` ending in .js/.mjs: fetch it, follow its sourceMappingURL
 *   (scope-checked like every hop), parse the map.
 * - otherwise: probe the fixed spec/GraphQL candidates on that origin.
 * assertScope/transport/governor are injectable; transport must not
 * follow redirects itself (scopeCheckedFetch owns hops).
 */
export async function discoverApiSurface(rawUrl, {
  assertScope, transport, governor = null, maxRequests = DISCOVERY_LIMITS.defaultRequests,
} = {}) {
  if (typeof assertScope !== 'function') throw errors.validation('discoverApiSurface needs assertScope(url, method)');
  if (typeof transport !== 'function') throw errors.validation('discoverApiSurface needs a transport(url, opts)');
  let base;
  try { base = new URL(String(rawUrl ?? '')); } catch { throw errors.validation('That is not a valid URL', { field: 'url' }); }
  if (!['http:', 'https:'].includes(base.protocol)) throw errors.validation('Only http(s) URLs can be discovered', { field: 'url' });
  const budget = Math.min(DISCOVERY_LIMITS.maxRequests, Math.max(1, Number(maxRequests) || DISCOVERY_LIMITS.defaultRequests));
  const attempts = [];
  let used = 0;
  const fetchChecked = async (url, { method = 'GET', headers = {}, body = undefined } = {}) => {
    if (used >= budget) return { skipped: 'request-budget' };
    used += 1;
    try {
      const res = await scopeCheckedFetch(url, {
        method, headers: { 'User-Agent': 'B0SS-Hunter/1.0 (authorised security research)', ...headers },
        body, assertScope, transport, governor, maxRedirects: 3,
      });
      const text = String(res.body ?? '').slice(0, DISCOVERY_LIMITS.bodyChars);
      attempts.push({ url, method, status: res.status, hops: res.hops?.length ?? 1 });
      return { status: res.status, text, finalUrl: res.finalUrl };
    } catch (err) {
      // Scope refusal / governor / transport: recorded, never retried
      // around. An out-of-scope candidate was NOT fetched.
      attempts.push({ url, method, refused: String(err?.message ?? err).slice(0, 160) });
      return { refused: String(err?.message ?? err).slice(0, 160) };
    }
  };

  const templates = new Map();
  const addTemplates = (list) => {
    for (const t of list ?? []) if (!templates.has(t.template)) templates.set(t.template, t);
  };
  const result = {
    ok: true, url: base.toString(), origin: base.origin,
    openapi: null, graphql: null, sourceMap: null, templates: [], attempts,
    requestsUsed: 0, note: 'Discovered operations/templates are leads, not findings. Test them in scope (differential_test / http_fetch) before claiming anything.',
  };

  if (/\.(m?js)(\?|$)/i.test(base.pathname)) {
    const js = await fetchChecked(base.toString());
    if (js.text) {
      addTemplates(extractEndpointTemplates(js.text));
      const mapRef = js.text.match(/[#*]\s*sourceMappingURL=(\S+)/)?.[1]?.trim();
      if (mapRef && !mapRef.startsWith('data:')) {
        let mapUrl = null;
        try { mapUrl = new URL(mapRef, js.finalUrl ?? base.toString()).toString(); } catch { /* malformed ref: skip */ }
        if (mapUrl) {
          const map = await fetchChecked(mapUrl);
          if (map.text) {
            result.sourceMap = { url: mapUrl, ...parseSourceMap(map.text) };
            if (result.sourceMap.templates) addTemplates(result.sourceMap.templates);
          }
        }
      } else if (mapRef?.startsWith('data:')) {
        result.sourceMap = { inline: true, note: 'Inline data: source map — templates extracted from the bundle only.' };
      }
    }
    result.templates = [...templates.values()].slice(0, DISCOVERY_LIMITS.maxTemplates);
    result.requestsUsed = used;
    return result;
  }

  for (const path of SPEC_CANDIDATES) {
    if (result.openapi || used >= budget) break;
    const res = await fetchChecked(new URL(path, base.origin).toString(), { headers: { Accept: 'application/json' } });
    if (res.status === 200 && res.text) {
      const spec = parseOpenApi(res.text);
      if (spec) {
        result.openapi = { url: new URL(path, base.origin).toString(), ...spec };
        addTemplates(spec.operations.map((op) => ({
          template: op.template, slots: op.slots, queryKeys: [], via: 'openapi',
        })));
      }
    }
  }
  for (const path of GRAPHQL_CANDIDATES) {
    if (result.graphql || used >= budget) break;
    const url = new URL(path, base.origin).toString();
    // Read-only introspection. POST because that is the GraphQL
    // transport; scope is asserted for POST, so a GET-only asset
    // refuses it cleanly and nothing is sent.
    const res = await fetchChecked(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: INTROSPECTION_QUERY }),
    });
    if (res.status === 200 && res.text) {
      const gql = parseGraphqlIntrospection(res.text);
      if (gql) result.graphql = { url, ...gql };
    }
  }
  result.templates = [...templates.values()].slice(0, DISCOVERY_LIMITS.maxTemplates);
  result.requestsUsed = used;
  return result;
}
