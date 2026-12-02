/**
 * Local end-to-end server for browser checks: the test harness (in-memory
 * Mongo, mock LLM, mock HackerOne/Bugcrowd, inline worker) exposed on a fixed
 * port so a production frontend build can talk to it.
 *   E2E_PORT=18080 E2E_ORIGIN=http://localhost:4173 node tools/e2e-server.mjs
 * Never used in production.
 */
import http from 'node:http';
const PORT = Number(process.env.E2E_PORT ?? 18080);
const ORIGIN = process.env.E2E_ORIGIN ?? 'http://localhost:4173';
process.env.GUEST_MESSAGE_LIMIT ??= '1';
const { setup } = await import('../test/helpers/setup.js');
const h = await setup();
process.env.CORS_ORIGINS = ORIGIN;
process.env.PUBLIC_API_URL = `http://localhost:${PORT}/v1`;
const { reloadConfig } = await import('../src/config/env.js');
reloadConfig();
const { createApp } = await import('../src/app.js');
const { attachVoiceServer } = await import('../src/services/voice.js');
const server = http.createServer(createApp());
attachVoiceServer(server);
// Admin access needs a Google-verified email. There is no Google here, so the
// E2E_ADMIN_EMAIL account is treated as "signed in with Google" once it exists.
const E2E_ADMIN = (process.env.E2E_ADMIN_EMAIL ?? '').toLowerCase();
if (E2E_ADMIN) {
  const { User } = await import('../src/db/models/account.js');
  setInterval(() => {
    User.updateOne({ email: E2E_ADMIN, googleSub: { $exists: false } }, { $set: { googleSub: 'g-e2e-admin', googleEmail: E2E_ADMIN } }).catch(() => {});
  }, 500).unref();
}
// E2E_SEED_EMAIL: once that account exists, give it goals, War Room data,
// Library files and a disclosed Feed item, so the pages render with content.
const SEED = (process.env.E2E_SEED_EMAIL ?? '').toLowerCase();
if (SEED) {
  const { User } = await import('../src/db/models/account.js');
  const { DisclosedFinding } = await import('../src/db/models/ops.js');
  const wr = await import('../src/services/warroom.js');
  const goals = await import('../src/services/goals.js');
  const files = await import('../src/services/files.js');
  const { resolveWorkspacePath } = await import('../src/storage/workspace.js');
  const fsp = await import('node:fs/promises');
  const path = await import('node:path');
  let seeded = false;
  const timer = setInterval(async () => {
    if (seeded) return;
    const u = await User.findOne({ email: SEED }).catch(() => null);
    if (!u) return;
    seeded = true;
    clearInterval(timer);
    const uid = String(u._id);
    const by = { kind: 'agent', label: 'B0SS', jobId: null };
    const host = (await wr.addNode(uid, { type: 'asset', label: 'shop.example.test', target: 'example.test' })).node;
    const api = (await wr.addNode(uid, { type: 'asset', label: 'api.example.test', target: 'example.test' })).node;
    const ep1 = (await wr.addNode(uid, { type: 'endpoint', label: '/api/v2/orders/{id}', parentId: api.id, target: 'example.test' })).node;
    const ep2 = (await wr.addNode(uid, { type: 'endpoint', label: '/account/avatar-upload', parentId: host.id, target: 'example.test' })).node;
    await wr.addNode(uid, { type: 'tech', label: 'Express 4', parentId: api.id, target: 'example.test' });
    const f1 = (await wr.addNode(uid, { type: 'finding', label: 'IDOR on order details', severity: 'high', parentId: ep1.id, evidence: 'GET /api/v2/orders/1042 as user B returned user A\'s order (200).', target: 'example.test' })).node;
    const f2 = (await wr.addNode(uid, { type: 'finding', label: 'Stored XSS via SVG avatar', severity: 'medium', parentId: ep2.id, target: 'example.test' })).node;
    await wr.addNode(uid, { type: 'finding', label: 'Verbose stack traces', severity: 'low', parentId: api.id, target: 'example.test' });
    await wr.proposeChain(uid, { title: 'XSS to account takeover through order export', steps: [f2.id, f1.id], impact: 'Script in the avatar reads any order id and exports it.', severity: 'critical' }, { createdBy: by });
    await wr.addNode(uid, { type: 'asset', label: 'portal.second-target.test', target: 'second-target.test' });
    await goals.createGoal(uid, { title: 'Re-check api.example.test after the next deploy', reason: 'Old admin route answered 403 instead of 404', target: 'api.example.test', nextStep: 'Probe /admin/v1 with a low-privilege session', runAt: new Date(Date.now() + 864e5).toISOString() }, { createdBy: by });
    await goals.createGoal(uid, { title: 'Map GraphQL schema on portal', target: 'portal.second-target.test' }, { createdBy: { kind: 'subagent', label: 'Recon worker 1', jobId: null } });
    await goals.createGoal(uid, { title: 'Write up the order IDOR' }, { createdBy: { kind: 'user', label: 'You' } });
    const root = await resolveWorkspacePath(uid, 'reports/idor-orders.md');
    await fsp.mkdir(path.dirname(root), { recursive: true });
    await fsp.writeFile(root, '# IDOR on order details\n\n**Severity:** High\n\n## Steps\n1. Sign in as user B\n2. Request `/api/v2/orders/1042`\n');
    await files.shareWorkspaceFile(uid, 'reports/idor-orders.md');
    const log = await resolveWorkspacePath(uid, 'logs/recon.log');
    await fsp.mkdir(path.dirname(log), { recursive: true });
    await fsp.writeFile(log, 'subfinder: 14 hosts\nhttpx: 9 alive\n');
    await files.shareWorkspaceFile(uid, 'logs/recon.log');
    await DisclosedFinding.create({ submissionId: u._id, userId: u._id, platform: 'hackerone', programName: 'Example Program', title: 'IDOR exposes other customers\' orders', severity: 'high', priority: 'P2', timeline: [{ at: new Date(Date.now() - 30 * 864e5), label: 'Recon mapped the API' }, { at: new Date(Date.now() - 29 * 864e5), label: 'Access-control check on order ids' }, { at: new Date(Date.now() - 20 * 864e5), label: 'Fixed by the program' }], disclosedAt: new Date(Date.now() - 2 * 864e5), publicUrl: 'https://hackerone.com/reports/000000', verifiedVia: 'hackerone_api' });
    console.log('e2e seed: done for', SEED);
  }, 500);
  timer.unref();
}
server.listen(PORT, () => console.log(`e2e api on http://localhost:${PORT}/v1 (origin ${ORIGIN})`));
const stop = async () => { server.close(); await h.teardown(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
