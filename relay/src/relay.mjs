/*
  B0SS AI relay (runs on the laptop, next to the B0SS server).

  The main B0SS server (Render) sends its AI calls here while the laptop is on, so
  they use the laptop's paid AI key. When this is off, Render uses its own key.

    POST /ai/v1/chat/completions   -> AI_BASE_URL/chat/completions (streaming too)
    GET  /ai/v1/health             -> { ok: true } when the upstream key is set

  Security: every request needs header `x-relay-token: <AI_RELAY_TOKEN>` (compared in
  constant time); body limit; rate limits; only this one route is forwarded; the key
  never leaves the laptop; prompts and replies are never logged (only status + timing).
*/
import http from 'node:http';
import crypto from 'node:crypto';

const PREFIX = '/ai/v1';

export function createRelay({
  token = process.env.AI_RELAY_TOKEN ?? '',
  upstream = process.env.AI_BASE_URL ?? '',
  apiKey = process.env.AI_API_KEY ?? '',
  maxBodyBytes = Number(process.env.RELAY_MAX_BODY_BYTES ?? 2_000_000),
  perMinute = Number(process.env.RELAY_RATE_PER_MIN ?? 120),
  timeoutMs = Number(process.env.RELAY_TIMEOUT_MS ?? 180_000),
  log = (line) => console.log(line),
} = {}) {
  const expected = crypto.createHash('sha256').update(String(token)).digest();
  const calls = []; // timestamps of accepted requests (sliding minute)
  const badAuth = new Map(); // ip -> { count, since }

  const tokenOk = (given) => token.length >= 32 && crypto.timingSafeEqual(crypto.createHash('sha256').update(String(given ?? '')).digest(), expected);
  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };

  return http.createServer(async (req, res) => {
    const started = Date.now();
    const ip = String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress ?? '');
    const path = (req.url ?? '').split('?')[0];
    const done = (status) => log(`${new Date().toISOString()} ${req.method} ${path} ${status} ${Date.now() - started}ms`);

    // Too many wrong tokens from one address: lock it out for 15 minutes.
    const strikes = badAuth.get(ip);
    if (strikes && Date.now() - strikes.since > 15 * 60_000) badAuth.delete(ip);
    if ((badAuth.get(ip)?.count ?? 0) >= 20) {
      done(429);
      return json(res, 429, { error: { code: 'rate_limited', message: 'Too many failed attempts' } }, { 'Retry-After': '900' });
    }
    if (!tokenOk(req.headers['x-relay-token'])) {
      const s = badAuth.get(ip) ?? { count: 0, since: Date.now() };
      s.count += 1;
      badAuth.set(ip, s);
      done(401);
      return json(res, 401, { error: { code: 'unauthorized', message: 'Bad relay token' } });
    }

    if (req.method === 'GET' && path === `${PREFIX}/health`) {
      done(upstream && apiKey ? 200 : 503);
      return json(res, upstream && apiKey ? 200 : 503, { ok: Boolean(upstream && apiKey) });
    }
    if (req.method !== 'POST' || path !== `${PREFIX}/chat/completions`) {
      done(404);
      return json(res, 404, { error: { code: 'not_found', message: 'Only chat/completions is relayed' } });
    }

    const now = Date.now();
    while (calls.length && now - calls[0] > 60_000) calls.shift();
    if (calls.length >= perMinute) {
      done(429);
      return json(res, 429, { error: { code: 'rate_limited', message: 'Relay is busy' } }, { 'Retry-After': '30' });
    }
    calls.push(now);

    // Read the body with a hard size limit.
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBodyBytes) {
          done(413);
          return json(res, 413, { error: { code: 'too_large', message: 'Request body too large' } });
        }
        chunks.push(chunk);
      }
    } catch {
      return res.destroy();
    }
    const body = Buffer.concat(chunks);
    try {
      JSON.parse(body.toString('utf8'));
    } catch {
      done(400);
      return json(res, 400, { error: { code: 'bad_json', message: 'Body must be JSON' } });
    }

    // Forward to the laptop's AI provider with the laptop's key; pipe the answer back as-is.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    res.on('close', () => controller.abort());
    try {
      const up = await fetch(`${upstream.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });
      res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') ?? 'application/json', 'Cache-Control': 'no-store', ...(up.headers.get('retry-after') && { 'Retry-After': up.headers.get('retry-after') }) });
      if (up.body) for await (const piece of up.body) res.write(piece);
      res.end();
      done(up.status);
    } catch {
      done(502);
      if (!res.headersSent) json(res, 502, { error: { code: 'upstream_unreachable', message: 'AI provider could not be reached from the laptop' } });
      else res.end();
    } finally {
      clearTimeout(timer);
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const token = process.env.AI_RELAY_TOKEN ?? '';
  if (token.length < 32) {
    console.error('AI_RELAY_TOKEN missing or shorter than 32 characters; relay not started.');
    process.exit(1);
  }
  const port = Number(process.env.RELAY_PORT ?? 8070);
  createRelay().listen(port, process.env.RELAY_HOST ?? '127.0.0.1', () => console.log(`AI relay on :${port}`));
}
