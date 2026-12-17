/**
 * Test harness: in-memory Mongo, mock LLM + mock platforms, a real HTTP
 * server with the inline worker running. No real keys, no internet.
 *
 * Env must be set BEFORE importing the app (config loads at import time), so
 * this module sets env first and dynamically imports everything.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

export async function setup({ allowPrivateTargets = true, startWorker = true } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-test-'));
  process.env.NODE_ENV = 'test';
  process.env.PORT = '0';
  process.env.DATA_DIR = path.join(tmpDir, 'data');
  process.env.JWT_SECRET = 'test-jwt-secret-that-is-long-enough-123456';
  process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
  process.env.URL_SIGNING_SECRET = 'test-signing-secret-long-enough';
  // Mock ports can be moved (TEST_PORT_BASE) so two test runs can share a machine
  const PB = Number(process.env.TEST_PORT_BASE || 11434);
  process.env.AI_BASE_URL = `http://127.0.0.1:${PB}/v1`;
  process.env.AI_MODEL = 'mock-model';
  process.env.AI_API_KEY = 'mock-key';
  process.env.AI_FAST_MODEL = 'mock-model';
  process.env.HACKERONE_API_BASE = `http://127.0.0.1:${PB + 1}/v1`;
  process.env.BUGCROWD_API_BASE = `http://127.0.0.1:${PB + 2}/v1`;
  process.env.WEB_SEARCH_URL = `http://127.0.0.1:${PB}/search`;
  process.env.ALLOW_PRIVATE_NETWORK_TARGETS = allowPrivateTargets ? 'true' : 'false';
  process.env.WORKER_MODE = 'inline';
  process.env.CORS_ORIGINS = 'http://localhost:5173';
  // Most suites send many messages from email accounts; the Google gate has its own suite.
  process.env.GUEST_MESSAGE_LIMIT ??= '100000';
  // Every test account signs up from 127.0.0.1; the per-network rule has its own suite.
  process.env.FREE_MESSAGE_PER_IP ??= 'false';
  // Most suites test hunting, not the wallet: new test accounts start with a balance.
  // The gate and billing suites set this to 0.
  process.env.TEST_SIGNUP_CREDITS ??= '100000000';
  // The live default is TEST mode; most suites test production rules (own suite for test mode).
  process.env.PLATFORM_MODE_DEFAULT ??= 'production';
  process.env.FREE_MESSAGE_TOKEN_BUDGET ??= '400000';
  process.env.FREE_MESSAGE_MAX_STEPS ??= '1000';

  const { MongoMemoryServer } = await import('mongodb-memory-server');
  // Keep mongod's files inside the test tmp dir so teardown removes them
  // (/tmp is a small tmpfs; stray mongo-mem-* dirs fill it up).
  const mongoPath = path.join(tmpDir, 'mongo');
  fs.mkdirSync(mongoPath, { recursive: true });
  const mongod = await MongoMemoryServer.create({ instance: { dbPath: mongoPath } });
  process.env.MONGODB_URI = mongod.getUri();

  const { createMockLlmServer } = await import('../../tools/mock-llm.js');
  const { createHackerOneMock, createBugcrowdMock } = await import('../../tools/mock-platforms.js');
  const mockLlm = createMockLlmServer();
  const mockH1 = createHackerOneMock();
  const mockBc = createBugcrowdMock();
  // A listen error (port still held by a previous file's server) must
  // reject, never hang setup forever with every test pending.
  const listen = (srv, port) => new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, () => { srv.removeListener('error', reject); resolve(); });
  });
  await Promise.all([listen(mockLlm, PB), listen(mockH1, PB + 1), listen(mockBc, PB + 2)]);

  const { connectMongo, disconnectMongo } = await import('../../src/db/mongo.js');
  await connectMongo();
  const { createApp } = await import('../../src/app.js');
  const { attachVoiceServer } = await import('../../src/services/voice.js');
  const { runWorkerLoop } = await import('../../src/services/jobs.js');
  const { jobHandlers, setInlineWorker } = await import('../../src/services/agent.js');
  const { runExport } = await import('../../src/services/integrations.js');

  const app = createApp();
  const server = http.createServer(app);
  const voiceWss = attachVoiceServer(server);
  const worker = startWorker ? runWorkerLoop({ ...jobHandlers, export: runExport }, { pollMs: 200 }) : null;
  if (worker) setInlineWorker(worker);
  await listen(server, 0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  // Signed URLs (downloads, exports, voice socket) are built from the public
  // API URL, so point it at this test server now that the port is known.
  process.env.PUBLIC_API_URL = `${base}/v1`;
  const { reloadConfig } = await import('../../src/config/env.js');
  reloadConfig();

  const { default: supertest } = await import('supertest');
  const request = supertest(app);

  async function signup(name = 'Test User', email = `test-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`) {
    const res = await request.post('/v1/auth/signup').send({ name, email, password: 'correct-horse-battery' });
    if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
    const credits = Number(process.env.TEST_SIGNUP_CREDITS || 0);
    if (credits > 0) {
      const { User } = await import('../../src/db/models/account.js');
      await User.updateOne({ _id: res.body.user.id }, { $set: { credits } });
    }
    return { token: res.body.token, user: res.body.user, refreshToken: res.body.refreshToken };
  }

  const auth = (token) => ({ Authorization: `Bearer ${token}` });

  /**
   * Admin access needs a Google-verified email in ADMIN_EMAILS (a typed email is
   * not proof of ownership). Tests stand in for "this account signed in with
   * Google" by writing the verified-Google fields directly.
   */
  async function signupAdmin(name, email) {
    const account = await signup(name, email);
    const { User } = await import('../../src/db/models/account.js');
    await User.updateOne({ _id: account.user.id }, { $set: { googleSub: `g-test-${crypto.randomUUID()}`, googleEmail: email.toLowerCase() } });
    return account;
  }

  /** Reads an SSE stream until a `done`/`error` event, returns all events. */
  async function readStream(url, token, { method = 'POST', body = null, timeoutMs = 30000 } = {}) {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { ...auth(token), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok && res.headers.get('content-type')?.includes('application/json')) {
      const err = await res.json();
      throw new Error(`stream request failed ${res.status}: ${JSON.stringify(err)}`);
    }
    const events = [];
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (Date.now() > deadline) throw new Error(`stream timed out after ${timeoutMs}ms; got: ${JSON.stringify(events.map((e) => e.type))}`);
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const splitAt = buf.lastIndexOf('\n\n');
      if (splitAt === -1) continue;
      const chunk = buf.slice(0, splitAt);
      buf = buf.slice(splitAt + 2);
      for (const block of chunk.split('\n\n')) {
        let type = 'message';
        let data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) type = line.slice(6).trim();
          if (line.startsWith('data:')) data = line.slice(5).trim();
        }
        if (!data) continue;
        events.push({ type, data: JSON.parse(data) });
        if (type === 'done' || type === 'error') {
          reader.cancel().catch(() => {});
          return events;
        }
      }
    }
    return events;
  }

  async function teardown() {
    worker?.stop();
    // Let in-flight turns / after-hunt memory saves finish before the database
    // goes away (they used to hit a closed Mongo client -> flaky file failures).
    try {
      const { Job } = await import('../../src/db/models/ops.js');
      const until = Date.now() + 8000;
      while (Date.now() < until && (await Job.countDocuments({ status: { $in: ['queued', 'running'] } })) > 0) await new Promise((r) => setTimeout(r, 100));
    } catch {
      /* best effort */
    }
    await new Promise((r) => setTimeout(r, 300));
    // Anything still running after this point is fire-and-forget work of a test
    // that already passed; a closed client there is not a failure of that test.
    process.on('unhandledRejection', (err) => {
      if (err?.name === 'MongoNotConnectedError' || /Client must be connected|topology was destroyed|MongoClientClosedError/i.test(String(err?.message))) return;
      throw err;
    });
    // Open call sockets (and SSE streams) would keep server.close() waiting.
    for (const client of voiceWss?.clients ?? []) client.terminate();
    voiceWss?.close();
    server.closeAllConnections?.();
    // Bounded: a stuck close/stop must fail teardown fast, not hang the
    // whole serial suite with no output.
    const bounded = (promise, label) => Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`teardown timed out: ${label}`)), 20000).unref()),
    ]);
    await bounded(new Promise((r) => server.close(r)), 'server.close');
    await bounded(disconnectMongo(), 'disconnectMongo');
    await bounded(mongod.stop(), 'mongod.stop');
    mockLlm.close();
    mockH1.close();
    mockBc.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { app, request, base, port, signup, signupAdmin, auth, readStream, teardown, tmpDir };
}
