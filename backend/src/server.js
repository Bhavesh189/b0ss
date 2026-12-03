/**
 * API server entry point.
 *
 * - Connects Mongo (account data). In development with no MONGODB_URI it
 *   starts an in-memory Mongo so the server runs with zero setup; production
 *   requires a real URI.
 * - Serves the REST API (createApp) and the voice WebSocket on the same port.
 * - In `inline` worker mode the API process also runs the job worker, so
 *   hunts execute on a single box. Use `npm run worker` for a separate
 *   worker process in production.
 */
import http from 'node:http';
import { config } from './config/env.js';
import { connectMongo, disconnectMongo } from './db/mongo.js';
import { createApp } from './app.js';
import { runWorkerLoop } from './services/jobs.js';
import { startPlatformPoller } from './services/platform.js';
import { jobHandlers, setInlineWorker } from './services/agent.js';
import { runExport } from './services/integrations.js';
import { attachVoiceServer } from './services/voice.js';
import { runSchedulerLoop } from './services/scheduler.js';
import { logger } from './lib/logger.js';
import { loadPlatformState } from './services/platformState.js';
import { recordBoot } from './services/serverHealth.js';

async function ensureMongo() {
  if (config.MONGODB_URI) return connectMongo();
  if (config.isProd) throw new Error('MONGODB_URI is required in production');
  // Dev convenience: an in-memory database so `npm run dev` works with no setup.
  // Its files live under DATA_DIR (home disk), not /tmp: /tmp is a small tmpfs
  // here and mongod refuses to start when under 500 MB is free.
  const { MongoMemoryServer } = await import('mongodb-memory-server');
  const { mkdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const mongoPath = join(config.DATA_DIR, 'mongo');
  mkdirSync(mongoPath, { recursive: true });
  const mongod = await MongoMemoryServer.create({ instance: { dbPath: mongoPath } });
  await connectMongo(mongod.getUri());
  logger.info('Using in-memory MongoDB (development only)');
}

async function main() {
  await ensureMongo();
  // Admin list + Test/Production mode: load now, then keep the worker's copy fresh too.
  await loadPlatformState();
  await recordBoot();
  setInterval(() => loadPlatformState(), 15_000).unref();
  const app = createApp();
  const server = http.createServer(app);
  attachVoiceServer(server);

  if (config.WORKER_MODE === 'inline') {
    const worker = runWorkerLoop({ ...jobHandlers, export: runExport }, { pollMs: 500 });
    startPlatformPoller(); // checks filed reports for new triage replies
    setInlineWorker(worker);
    runSchedulerLoop();
    logger.info('Inline worker running (WORKER_MODE=inline)');
  }

  server.listen(config.PORT, () => {
    logger.info({ port: config.PORT, ai: config.aiConfigured ? 'configured' : 'not_configured' }, 'B0SS API listening');
  });

  const shutdown = async (signal) => {
    logger.info({ signal }, 'shutting down');
    server.close();
    await disconnectMongo().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
