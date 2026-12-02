/**
 * B0SS laptop controller.
 *
 * A tiny always-on HTTP service that lets the Admin page on hackwithai.xyz
 * start, stop and restart the B0SS server (the `b0ss` docker compose project)
 * and read its logs. It keeps running while B0SS itself is stopped, so the
 * website always has something to send "start" to.
 *
 * Safety rules (this service can touch the laptop, so they are strict):
 *  - Admin only: a B0SS *control* token (see backend/src/lib/controlToken.js)
 *    signed with a key derived from JWT_SECRET, and the email inside it must be
 *    in ADMIN_EMAILS. Empty ADMIN_EMAILS = everyone is denied.
 *  - A fixed allow-list of actions (start, stop, restart, status, logs). No
 *    request value ever reaches a shell; docker is spawned with fixed args.
 *  - CORS only for the B0SS website, rate limits per IP, no-store responses.
 *  - Secrets never logged; log lines are masked before they leave the laptop.
 *
 * Zero dependencies: Node's built-in http + crypto + child_process only.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const ACTIONS = Object.freeze(['start', 'stop', 'restart']);
export const LOG_SERVICES = Object.freeze(['all', 'api', 'relay', 'kokoro', 'controller']);

// Fixed docker compose arguments per action. Nothing from the request is added.
const ACTION_ARGS = {
  start: ['up', '-d', '--build', '--remove-orphans'],
  stop: ['down'],
  restart: ['restart'],
};
const ACTION_STATE = { start: 'starting', stop: 'stopping', restart: 'restarting' };
const ACTION_TIMEOUT_MS = 40 * 60 * 1000; // first build can take a while

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
export function loadConfig(env = process.env) {
  return {
    host: env.CONTROL_HOST || '127.0.0.1',
    port: Number.parseInt(env.CONTROL_PORT || '8090', 10),
    jwtSecret: env.JWT_SECRET || '',
    adminEmails: String(env.ADMIN_EMAILS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    allowedOrigins: String(env.CONTROL_ALLOWED_ORIGINS || 'https://hackwithai.xyz')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    // Any control token issued before this time (unix seconds) is refused: "log out everyone".
    tokensValidAfter: Number.parseInt(env.CONTROL_TOKENS_VALID_AFTER || '0', 10) || 0,
    kitDir: env.KIT_DIR || process.cwd(),
    apiHealthUrl: env.API_HEALTH_URL || 'http://127.0.0.1:8080/health',
    // Exact secret values to scrub from log lines
    secretValues: collectSecretValues(env),
  };
}

const SECRET_KEY_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|PRIVATE|BEARER|SESSION|COOKIE|URI)$/i;

function collectSecretValues(env) {
  const values = new Set();
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.length < 8 || !SECRET_KEY_RE.test(key)) continue;
    values.add(value);
    // The password inside a mongodb://user:pass@host URI
    const m = /^[a-z+]+:\/\/[^:/@]+:([^@]+)@/i.exec(value);
    if (m && m[1].length >= 4) values.add(m[1]);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

// ---------------------------------------------------------------------------
// Control token verification (HS256, no library)
// ---------------------------------------------------------------------------
export function controlSigningKey(jwtSecret) {
  return crypto.createHmac('sha256', jwtSecret).update('b0ss-control-token-v1').digest();
}

const b64urlJson = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/** Returns the admin claims, or null for anything that is not a valid admin control token. */
export function verifyControlToken(token, config, now = Date.now()) {
  if (!config.jwtSecret || config.adminEmails.length === 0) return null;
  if (typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header;
  let claims;
  try {
    header = b64urlJson(parts[0]);
    claims = b64urlJson(parts[1]);
  } catch {
    return null;
  }
  if (header?.alg !== 'HS256') return null;
  const expected = crypto.createHmac('sha256', controlSigningKey(config.jwtSecret)).update(`${parts[0]}.${parts[1]}`).digest();
  let given;
  try {
    given = Buffer.from(parts[2], 'base64url');
  } catch {
    return null;
  }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;

  const nowSec = Math.floor(now / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== 'b0ss' || !aud.includes('b0ss-control') || claims.typ !== 'control') return null;
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec) return null;
  if (typeof claims.iat === 'number' && claims.iat < config.tokensValidAfter) return null;
  const email = String(claims.email || '').toLowerCase();
  if (!email || !config.adminEmails.includes(email)) return null;
  return { sub: String(claims.sub || ''), email };
}

// ---------------------------------------------------------------------------
// Log masking
// ---------------------------------------------------------------------------
export function createMasker(secretValues = []) {
  const patterns = [
    [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1•••'],
    [/(\b[a-z+]+:\/\/[^:/@\s]+:)[^@\s]+(@)/gi, '$1•••$2'],
    [/\b(\w*(?:key|token|secret|password|passwd|pwd|auth|cookie|session)\w*)(["']?\s*[:=]\s*["']?)([^\s"',;&]{4,})/gi, '$1$2•••'],
    [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '•••jwt•••'],
    [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '•••'],
    [/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\b/g, '•••'],
  ];
  return (line) => {
    let out = String(line);
    for (const value of secretValues) out = out.split(value).join('•••');
    for (const [re, rep] of patterns) out = out.replace(re, rep);
    return out;
  };
}

// ---------------------------------------------------------------------------
// Rate limiting: fixed windows per key, in memory
// ---------------------------------------------------------------------------
export function createRateLimiter() {
  const buckets = new Map();
  return function hit(key, max, windowMs, now = Date.now()) {
    let b = buckets.get(key);
    if (!b || now >= b.resetAt) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(key, b);
    }
    b.count += 1;
    if (buckets.size > 5000) for (const [k, v] of buckets) if (now >= v.resetAt) buckets.delete(k);
    return b.count <= max ? 0 : Math.ceil((b.resetAt - now) / 1000);
  };
}

// ---------------------------------------------------------------------------
// Docker runner (the only thing that touches the laptop). Tests pass a fake.
// ---------------------------------------------------------------------------
export function createDockerRunner(kitDir) {
  const opts = { cwd: kitDir, shell: false, windowsHide: true, env: process.env };
  return {
    run(args, { timeoutMs = 60_000, onLine } = {}) {
      return new Promise((resolve) => {
        const child = spawn('docker', ['compose', ...args], opts);
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
        const feed = (chunk, isErr) => {
          const text = chunk.toString();
          if (isErr) stderr += text;
          else stdout += text;
          if (onLine) for (const l of text.split(/\r?\n/)) if (l.trim()) onLine(l);
        };
        child.stdout.on('data', (c) => feed(c, false));
        child.stderr.on('data', (c) => feed(c, true));
        child.on('error', (err) => {
          clearTimeout(timer);
          resolve({ code: -1, stdout, stderr: stderr + String(err.message) });
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? -1, stdout: stdout.slice(-200_000), stderr: stderr.slice(-50_000) });
        });
      });
    },
    stream(args) {
      return spawn('docker', ['compose', ...args], opts);
    },
  };
}

export function parseComposePs(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  let rows;
  try {
    const parsed = JSON.parse(text);
    rows = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    rows = text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
  return rows.map((r) => ({
    service: String(r.Service || r.Name || ''),
    state: String(r.State || '').toLowerCase(),
    status: String(r.Status || ''),
    health: String(r.Health || ''),
  }));
}

// ---------------------------------------------------------------------------
// The HTTP server
// ---------------------------------------------------------------------------
export function createController({ config = loadConfig(), runner, fetchHealth, now = Date.now } = {}) {
  runner ??= createDockerRunner(config.kitDir);
  fetchHealth ??= async () => {
    try {
      const res = await fetch(config.apiHealthUrl, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return { ok: false, status: res.status };
      return { ok: true, ...(await res.json().catch(() => ({}))) };
    } catch {
      return { ok: false };
    }
  };
  const mask = createMasker(config.secretValues);
  const limit = createRateLimiter();

  // What the controller itself did, newest last (also streamable as service "controller")
  const ownLog = [];
  const ownListeners = new Set();
  function note(text) {
    const line = `${new Date(now()).toISOString()} ${mask(text)}`;
    ownLog.push(line);
    if (ownLog.length > 500) ownLog.shift();
    for (const fn of ownListeners) fn(line);
  }

  let busy = null; // { action, startedAt }
  let lastAction = null; // { action, ok, startedAt, finishedAt, error }
  let liveStreams = 0;

  async function runAction(action) {
    busy = { action, startedAt: new Date(now()).toISOString() };
    note(`[controller] ${action} requested`);
    const result = await runner.run(ACTION_ARGS[action], { timeoutMs: ACTION_TIMEOUT_MS, onLine: (l) => note(`[compose] ${l}`) });
    const ok = result.code === 0;
    lastAction = {
      action,
      ok,
      startedAt: busy.startedAt,
      finishedAt: new Date(now()).toISOString(),
      error: ok ? null : mask((result.stderr || result.stdout || 'docker compose failed').trim().split(/\r?\n/).slice(-3).join(' ')).slice(0, 400),
    };
    note(`[controller] ${action} ${ok ? 'finished' : `failed (exit ${result.code})`}`);
    busy = null;
    return lastAction;
  }

  async function getStatus() {
    const [ps, health] = await Promise.all([runner.run(['ps', '--all', '--format', 'json'], { timeoutMs: 15_000 }), fetchHealth()]);
    const dockerOk = ps.code === 0;
    const services = dockerOk ? parseComposePs(ps.stdout) : [];
    const api = services.find((s) => s.service === 'api');
    let state;
    if (busy) state = ACTION_STATE[busy.action];
    else if (!dockerOk) state = 'docker_unavailable';
    else if (api?.state === 'running' && health.ok) state = 'on';
    else if (api?.state === 'running' || api?.state === 'restarting') state = 'starting';
    else state = 'off';
    return {
      state,
      busy,
      lastAction,
      docker: dockerOk ? 'up' : 'down',
      api: { health: health.ok ? 'ok' : 'down', db: health.db ?? null, ai: health.ai ?? null },
      services,
      controller: { startedAt: startedAt },
      checkedAt: new Date(now()).toISOString(),
    };
  }
  const startedAt = new Date(now()).toISOString();

  // ---- small response helpers ----
  function corsHeaders(req) {
    const origin = req.headers.origin;
    if (origin && config.allowedOrigins.includes(origin)) {
      return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Credentials': 'false' };
    }
    return { Vary: 'Origin' };
  }
  const baseHeaders = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  };
  function send(req, res, status, body, extra = {}) {
    res.writeHead(status, { ...baseHeaders, ...corsHeaders(req), 'Content-Type': 'application/json; charset=utf-8', ...extra });
    res.end(JSON.stringify(body));
  }
  const fail = (req, res, status, code, message, extra) => send(req, res, status, { error: { code, message } }, extra);

  function clientIp(req) {
    // Behind the Cloudflare tunnel every request comes from cloudflared; CF tells us the real client.
    return String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown').slice(0, 64);
  }

  function authenticate(req) {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    return verifyControlToken(token, config, now());
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://controller.local');
    const path = url.pathname;
    const ip = clientIp(req);

    // Browsers from other sites never get CORS headers, so they can't read anything.
    if (req.headers.origin && !config.allowedOrigins.includes(req.headers.origin)) {
      return fail(req, res, 403, 'origin_not_allowed', 'This origin may not use the controller');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...baseHeaders,
        ...corsHeaders(req),
        'Access-Control-Allow-Methods': 'GET, POST',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600',
      });
      return res.end();
    }

    // Unauthenticated liveness only: tells the page "the laptop is reachable", nothing else.
    if (path === '/health' && req.method === 'GET') return send(req, res, 200, { ok: true });

    const wait = limit(`all:${ip}`, 120, 60_000, now());
    if (wait) return fail(req, res, 429, 'rate_limited', 'Too many requests. Please slow down.', { 'Retry-After': String(wait) });

    const admin = authenticate(req);
    if (!admin) {
      const lockout = limit(`authfail:${ip}`, 20, 15 * 60_000, now());
      if (lockout) return fail(req, res, 429, 'rate_limited', 'Too many failed attempts.', { 'Retry-After': String(lockout) });
      return fail(req, res, 401, 'unauthorized', 'Admin sign-in required');
    }

    if (path === '/v1/status' && req.method === 'GET') return send(req, res, 200, await getStatus());

    const actionMatch = /^\/v1\/actions\/([a-z]+)$/.exec(path);
    if (actionMatch && req.method === 'POST') {
      const action = actionMatch[1];
      if (!ACTIONS.includes(action)) return fail(req, res, 400, 'unknown_action', 'Allowed actions: start, stop, restart');
      const w = limit(`action:${ip}`, 6, 60_000, now());
      if (w) return fail(req, res, 429, 'rate_limited', 'Too many actions. Wait a minute.', { 'Retry-After': String(w) });
      if (busy) return fail(req, res, 409, 'busy', `Already ${ACTION_STATE[busy.action]}`);
      note(`[controller] ${action} by ${admin.email}`);
      runAction(action).catch((err) => note(`[controller] ${action} crashed: ${err.message}`));
      return send(req, res, 202, { accepted: true, action, state: ACTION_STATE[action] });
    }

    if (path === '/v1/logs' && req.method === 'GET') return streamLogs(req, res, url);

    return fail(req, res, 404, 'not_found', 'Not found');
  }

  function streamLogs(req, res, url) {
    const service = url.searchParams.get('service') || 'all';
    if (!LOG_SERVICES.includes(service)) return fail(req, res, 400, 'unknown_service', `Allowed services: ${LOG_SERVICES.join(', ')}`);
    const tail = Math.min(Math.max(Number.parseInt(url.searchParams.get('tail') || '200', 10) || 200, 1), 1000);
    const follow = url.searchParams.get('follow') !== '0';
    if (liveStreams >= 4) return fail(req, res, 429, 'too_many_streams', 'Close another log window first');

    res.writeHead(200, { ...baseHeaders, ...corsHeaders(req), 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    liveStreams += 1;
    const sendLine = (svc, text) => res.write(`event: line\ndata: ${JSON.stringify({ service: svc, text: mask(text).slice(0, 4000) })}\n\n`);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    let child = null;
    let ownListener = null;
    const cleanup = () => {
      clearInterval(heartbeat);
      if (ownListener) ownListeners.delete(ownListener);
      if (child && child.exitCode === null) child.kill('SIGTERM');
      liveStreams = Math.max(0, liveStreams - 1);
    };
    req.on('close', cleanup);

    if (service === 'controller' || service === 'all') {
      for (const line of ownLog.slice(-tail)) sendLine('controller', line);
      if (follow) {
        ownListener = (line) => sendLine('controller', line);
        ownListeners.add(ownListener);
      }
    }
    if (service !== 'controller') {
      const args = ['logs', '--no-color', '--timestamps', '--tail', String(tail)];
      if (follow) args.push('--follow');
      if (service !== 'all') args.push(service);
      child = runner.stream(args);
      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const raw of lines) {
          if (!raw.trim()) continue;
          // compose prefixes lines with "api-1  | "
          const m = /^([a-z0-9_-]+?)(?:-\d+)?\s+\|\s?(.*)$/i.exec(raw);
          sendLine(m ? m[1] : service, m ? m[2] : raw);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', () => res.write(`event: end\ndata: ${JSON.stringify({ reason: 'docker_unavailable' })}\n\n`));
      child.on('close', () => {
        if (!follow || service !== 'all') {
          res.write(`event: end\ndata: ${JSON.stringify({ reason: 'stream_closed' })}\n\n`);
          if (!follow) res.end();
        }
      });
    } else if (!follow) {
      res.end();
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      note(`[controller] error: ${err.message}`);
      if (!res.headersSent) fail(req, res, 500, 'internal', 'Controller error');
      else res.end();
    });
  });
  server.requestTimeout = 0; // log streams stay open
  server.headersTimeout = 15_000;
  return { server, getStatus, note };
}

// Run directly: `node src/controller.mjs`
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('controller.mjs')) {
  const config = loadConfig();
  if (!config.jwtSecret) console.warn('[controller] JWT_SECRET is empty: every request will be denied.');
  if (config.adminEmails.length === 0) console.warn('[controller] ADMIN_EMAILS is empty: every request will be denied until you add your email.');
  const { server } = createController({ config });
  server.listen(config.port, config.host, () => console.log(`[controller] listening on ${config.host}:${config.port}, kit ${config.kitDir}`));
}
