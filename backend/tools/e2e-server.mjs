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
server.listen(PORT, () => console.log(`e2e api on http://localhost:${PORT}/v1 (origin ${ORIGIN})`));
const stop = async () => { server.close(); await h.teardown(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
