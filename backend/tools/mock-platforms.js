/**
 * Mock HackerOne + Bugcrowd APIs — for tests only.
 *
 * HackerOne mock on MOCK_HACKERONE_PORT (default 11435), Bugcrowd mock on
 * MOCK_BUGCROWD_PORT (default 11436). Valid credentials: any username with
 * token "valid-token" (HackerOne) / token "valid-user:valid-secret" (Bugcrowd);
 * anything else gets 401.
 *
 * The HackerOne mock also serves a fake target page at /target-page and a
 * protected page at /protected (needs any Authorization header) so the agent's
 * http_fetch tool can be tested end to end without the internet.
 *
 * Run: `node tools/mock-platforms.js`.
 */
import http from 'node:http';

const H1_PORT = Number(process.env.MOCK_HACKERONE_PORT ?? 11435);
const BC_PORT = Number(process.env.MOCK_BUGCROWD_PORT ?? 11436);

const PROGRAMS = [
  { id: '101', handle: 'example', name: 'Example Inc.', url: 'https://hackerone.com/example', state: 'public', submission_state: 'open', offers_bounties: true, bounty_range: { minimum_amount: 50, maximum_amount: 5000, currency: 'USD' } },
  { id: '102', handle: 'acme', name: 'Acme Corp', url: 'https://hackerone.com/acme', state: 'private', submission_state: 'open', offers_bounties: true, bounty_range: { minimum_amount: 100, maximum_amount: 10000, currency: 'USD' } },
];
const SCOPES = {
  example: [
    { id: 's1', asset_type: 'wildcard', asset_identifier: '*.example.com', in_scope: true, eligible_for_bounty: true, max_severity: 'critical', instruction: 'No DoS testing.' },
    { id: 's2', asset_type: 'url', asset_identifier: 'https://example.com', in_scope: true, eligible_for_bounty: true, max_severity: 'high', instruction: '' },
    { id: 's3', asset_type: 'url', asset_identifier: 'https://internal.example.com', in_scope: false, eligible_for_bounty: false, max_severity: 'none', instruction: 'Out of scope.' },
  ],
  acme: [{ id: 's4', asset_type: 'wildcard', asset_identifier: '*.acme.test', in_scope: true, eligible_for_bounty: true, max_severity: 'high', instruction: '' }],
};
const REPORTS = [
  { id: '201', title: 'Stored XSS in profile bio', state: 'triaged', severity_rating: 'high', bounty_amount: 750, bounty_currency: 'USD', url: 'https://hackerone.com/reports/201', created_at: '2026-11-20T10:00:00Z', program: { data: { attributes: { handle: 'example', name: 'Example Inc.' } } } },
];

// Reports filed through the mock (POST), with a triager comment added on the first status read.
const FILED_H1 = new Map();
const FILED_BC = new Map();

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
  });
}

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function h1Auth(req) {
  const h = req.headers.authorization ?? '';
  if (!h.startsWith('Basic ')) return false;
  const [, token] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  return token === 'valid-token';
}

/** Test helper: the program publicly discloses a filed report. */
export function discloseMockReport(id, at = new Date().toISOString()) {
  const r = FILED_H1.get(String(id));
  if (r) Object.assign(r.attributes, { disclosed_at: at, state: 'resolved' });
  return Boolean(r);
}

/** Public Bugcrowd disclosure pages served by the Bugcrowd mock (uuid -> report title). */
export const BC_DISCLOSURES = new Map();

export function createHackerOneMock() {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // Fake target pages for the agent's http_fetch tool (no auth needed).
    if (url.pathname === '/target-page') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Example target page</title></head><body><h1>Example target page</h1><p>server: nginx</p></body></html>');
      return;
    }
    // Demo app bundle (merged fixture — both rounds plant artefacts here):
    // the hunter-team Recon lead (TODO comment about the internal admin
    // API) and the hunter-depth artefacts (hidden endpoint, leaked test
    // key, source map). One handler only: a second /app.js handler below
    // this one would shadow it and the depth bundle would never serve.
    if (url.pathname === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end([
        '// app.js — demo target bundle',
        'window.__APP__ = { version: \'1.0.0\' };',
        '// TODO: internal API at /internal/api/v1/admin — debug endpoint, remove before prod',
        '// TODO: remove the /api/admin/debug endpoint before release',
        'const API_BASE = "/api/v1";',
        'const ADMIN_DEBUG = "/api/admin/debug";',
        'const API_KEY = "sk-test-4f8a2c1e9b7d4a6f8e2c5a9b1d3f7a5c";',
        'fetch(API_BASE + "/users/me").then((r) => r.json());',
        'fetch("https://api.example.com/graphql", { method: "POST" });',
        '//# sourceMappingURL=app.js.map',
        '',
      ].join('\n'));
      return;
    }
    if (url.pathname === '/protected') {
      if (!req.headers.authorization) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ profile: { username: 'tester', memberSince: 2024, reports: 3 } }));
      return;
    }
    // The hidden endpoint from the fixture above: live in the mock, so a
    // lead that names it can actually be followed up.
    if (url.pathname === '/api/admin/debug') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ debug: true, env: 'test', note: 'debug endpoint (fixture)' }));
      return;
    }
    // The other fixture paths analyze_js extracts (an API base, a user
    // endpoint, the bundle's source map, a hidden /admin/ route): all live,
    // so every lead the fixture plants can be followed up with a real fetch.
    if (url.pathname === '/internal/' || url.pathname === '/internal/api/v1/admin') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, fixture: true, path: url.pathname }));
      return;
    }
    if (url.pathname === '/api/v1' || url.pathname === '/users/me' || url.pathname === '/admin/') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, fixture: true, path: url.pathname }));
      return;
    }
    if (url.pathname === '/app.js.map') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: 3, file: 'app.js', sources: ['app.ts'], mappings: '' }));
      return;
    }
    if (!url.pathname.startsWith('/v1/')) return json(res, 404, { errors: [{ status: '404' }] });
    if (!h1Auth(req)) return json(res, 401, { errors: [{ status: '401', title: 'Unauthorized' }] });
    if (url.pathname === '/v1/hackers/programs') {
      const page = Number(url.searchParams.get('page[number]') ?? 1);
      const size = Number(url.searchParams.get('page[size]') ?? 25);
      const slice = PROGRAMS.slice((page - 1) * size, page * size);
      return json(res, 200, { data: slice.map((p) => ({ id: p.id, type: 'program', attributes: p })), links: { next: slice.length === size ? `https://api.hackerone.com/v1/hackers/programs?page[number]=${page + 1}` : null } });
    }
    const scopeMatch = url.pathname.match(/^\/v1\/hackers\/programs\/([^/]+)\/structured_scopes$/);
    if (scopeMatch) {
      const scopes = SCOPES[scopeMatch[1]] ?? [];
      return json(res, 200, { data: scopes.map((s) => ({ id: s.id, type: 'structured-scope', attributes: s })) });
    }
    if (url.pathname === '/v1/hackers/reports' && req.method === 'POST') {
      return readBody(req).then((body) => {
        const a = body?.data?.attributes ?? {};
        if (!a.team_handle || !a.title || !a.vulnerability_information || !a.impact) return json(res, 422, { errors: [{ status: '422', detail: 'team_handle, title, vulnerability_information and impact are required' }] });
        if (!SCOPES[a.team_handle]) return json(res, 422, { errors: [{ status: '422', detail: 'Unknown team' }] });
        const id = String(9000 + FILED_H1.size + 1);
        FILED_H1.set(id, { id, attributes: { title: a.title, state: 'new', severity_rating: a.severity_rating, created_at: new Date().toISOString() }, reads: 0 });
        return json(res, 201, { data: { id, type: 'report', attributes: { title: a.title, state: 'new' } } });
      });
    }
    const filed = url.pathname.match(/^\/v1\/hackers\/reports\/(9\d{3})$/);
    if (filed && FILED_H1.has(filed[1])) {
      const r = FILED_H1.get(filed[1]);
      r.reads += 1;
      const activities = r.reads > 1
        ? [{ id: `a${r.id}`, type: 'activity-comment', attributes: { message: 'Thanks! Can you share the exact request you used?', internal: false, created_at: new Date().toISOString() }, relationships: { actor: { data: { type: 'user', attributes: { username: 'triager-jane' } } } } }]
        : [];
      const state = r.attributes.disclosed_at ? 'resolved' : r.reads > 1 ? 'needs-more-info' : 'new';
      return json(res, 200, { data: { id: r.id, type: 'report', attributes: { ...r.attributes, state }, relationships: { activities: { data: activities } } } });
    }
    if (url.pathname === '/v1/hackers/me/reports') {
      return json(res, 200, { data: REPORTS.map((r) => ({ id: r.id, type: 'report', attributes: r })), links: { next: null } });
    }
    const reportMatch = url.pathname.match(/^\/v1\/hackers\/reports\/(\d+)$/);
    if (reportMatch) {
      const r = REPORTS.find((x) => x.id === reportMatch[1]);
      if (!r) return json(res, 404, { errors: [{ status: '404' }] });
      return json(res, 200, { data: { id: r.id, type: 'report', attributes: r } });
    }
    return json(res, 404, { errors: [{ status: '404' }] });
  });
}

function bcAuth(req) {
  const h = req.headers.authorization ?? '';
  return h === 'Token valid-user:valid-secret';
}

export function createBugcrowdMock() {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pub = url.pathname.match(/^\/disclosures\/([0-9a-f-]{36})(\/|$)/);
    if (pub) {
      if (!BC_DISCLOSURES.has(pub[1])) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body><h1>${BC_DISCLOSURES.get(pub[1])}</h1><p>Disclosed</p></body></html>`);
      return;
    }
    if (!bcAuth(req)) return json(res, 401, { errors: [{ status: '401', code: 'unauthorized', detail: 'bad token' }] });
    if (url.pathname === '/v1/engagements') {
      const limit = Number(url.searchParams.get('limit') ?? 25);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const items = [{ id: '301', attributes: { name: 'Bugcrowd Example', code: 'bcexample', brief_url: 'https://bugcrowd.com/bcexample', submission_state: 'open', bounty: true } }].slice(offset, offset + limit);
      return json(res, 200, { data: items, pagination: { has_more: false } });
    }
    const scopeMatch = url.pathname.match(/^\/v1\/engagements\/(\d+)\/scope$/);
    if (scopeMatch) {
      return json(res, 200, { data: [{ id: 'sc1', attributes: { target: '*.bugcrowd.test', in_scope: true, eligible_for_bounty: true, max_severity: 'high' } }], pagination: { has_more: false } });
    }
    if (url.pathname === '/v1/submissions' && req.method === 'POST') {
      if (url.searchParams.get('draft') !== 'true') return json(res, 403, { errors: [{ status: '403', code: 'draft_submission_required', detail: 'Submissions can only be created as drafts' }] });
      return readBody(req).then((body) => {
        if (!body.engagement_id) return json(res, 422, { errors: [{ status: '422', code: 'invalid', detail: 'engagement_id is required' }] });
        const id = `bc-${FILED_BC.size + 1}`;
        FILED_BC.set(id, { id, title: body.title });
        return json(res, 201, { data: { id, type: 'submission', attributes: { title: body.title, state: 'draft' } } });
      });
    }
    const bcFiled = url.pathname.match(/^\/v1\/submissions\/(bc-\d+)$/);
    if (bcFiled && FILED_BC.has(bcFiled[1])) {
      return json(res, 200, { data: { id: bcFiled[1], type: 'submission', attributes: { title: FILED_BC.get(bcFiled[1]).title, state: 'draft' } }, included: [] });
    }
    if (url.pathname === '/v1/submissions') {
      return json(res, 200, { data: [{ id: '401', attributes: { title: 'IDOR in invoices', state: 'triaged', severity: 'high', engagement_name: 'Bugcrowd Example', bounty_amount: 500, bounty_currency: 'USD', submitted_at: '2026-11-21T10:00:00Z' } }], pagination: { has_more: false } });
    }
    return json(res, 404, { errors: [{ status: '404', code: 'not_found', detail: 'no such resource' }] });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  createHackerOneMock().listen(H1_PORT, () => console.log(`mock HackerOne on :${H1_PORT}`));
  createBugcrowdMock().listen(BC_PORT, () => console.log(`mock Bugcrowd on :${BC_PORT}`));
}
