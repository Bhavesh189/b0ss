/**
 * Standalone job worker: `npm run worker`.
 *
 * Runs the durable job queue in its own process. Hunts keep running here
 * even when every browser tab is closed; a crashed worker's leases expire
 * and another worker resumes the jobs from their checkpoints.
 *
 * Run alongside the API server in production (WORKER_MODE=separate there).
 */
import { config } from './config/env.js';
import { connectMongo, disconnectMongo } from './db/mongo.js';
import { runWorkerLoop } from './services/jobs.js';
import { startPlatformPoller } from './services/platform.js';
import { jobHandlers } from './services/agent.js';
import { runExport } from './services/integrations.js';
import { runSchedulerLoop } from './services/scheduler.js';
import { logger } from './lib/logger.js';

async function main() {
  await connectMongo();
  // Same admin list + Test/Production mode as the API (separate-worker deployments).
  const { loadPlatformState } = await import('./services/platformState.js');
  await loadPlatformState();
  setInterval(() => loadPlatformState(), 15_000).unref();
  const worker = runWorkerLoop({ ...jobHandlers, export: runExport });
  const scheduler = runSchedulerLoop();
  startPlatformPoller(); // checks filed reports for new triage replies
  logger.info('B0SS worker running (jobs + scheduler)');

  const shutdown = async (signal) => {
    logger.info({ signal }, 'worker shutting down');
    worker.stop();
    scheduler.stop();
    // Give in-flight jobs a moment to finish their current step.
    await new Promise((r) => setTimeout(r, 2000));
    await disconnectMongo().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
});
