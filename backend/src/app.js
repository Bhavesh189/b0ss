/**
 * Express application: security middleware, routers and error handling.
 * Everything is mounted under /v1 (the frontend's VITE_API_BASE_URL ends in /v1).
 */
import { publicFeedRoutes, showcaseRoutes } from './routes/showcase.js';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { config } from './config/env.js';
import { logger } from './lib/logger.js';
import { requireAuth } from './middleware/auth.js';
import { limits } from './middleware/rateLimit.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { authRoutes } from './routes/auth.js';
import { accountRoutes } from './routes/account.js';
import { fileRoutes, signedRoutes } from './routes/files.js';
import { avatarRoutes } from './routes/avatar.js';
import { findingsRoutes } from './routes/findings.js';
import { onboardingRoutes } from './routes/onboarding.js';
import { chatRoutes } from './routes/chats.js';
import { huntActionRoutes } from './routes/huntActions.js';
import { agentRoutes } from './routes/agent.js';
import { armoryRoutes } from './routes/armory.js';
import { adminUsageRoutes } from './routes/adminUsage.js';
import { platformRoutes } from './routes/platform.js';
import { integrationRoutes, publicIntegrationRoutes } from './routes/integrations.js';
import { dataRoutes, exportDownloadRoutes } from './routes/data.js';
import { voiceRoutes } from './routes/voice.js';
import { adminRoutes } from './routes/admin.js';
import { platformStateFresh } from './services/platformState.js';
import { adminAnalyticsRoutes } from './routes/adminAnalytics.js';
import { canaryRoutes } from './routes/canary.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY);

  // A request id ties log lines together and is safe to show users in error reports.
  app.use((req, res, next) => {
    req.id = crypto.randomUUID();
    res.set('X-Request-Id', req.id);
    // API responses carry account/hunt data: never cacheable by default.
    // The few intentionally cacheable surfaces (public Feed, avatar image)
    // set their own Cache-Control later and override this.
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  // This is a JSON API: lock the CSP down completely; nothing here renders HTML.
  app.use(
    helmet({
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'cross-origin' }, // signed downloads open from the site's origin
      hsts: config.isProd ? { maxAge: 63072000, includeSubDomains: true, preload: true } : false,
    }),
  );

  const allowed = new Set(config.corsOrigins);
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || allowed.has(origin)),
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: ['Authorization', 'Content-Type', 'Accept', 'Last-Event-ID', 'X-B0SS-Device'],
      exposedHeaders: ['Retry-After', 'X-Request-Id'],
      maxAge: 600,
    }),
  );

  // Public OAuth callbacks (no payment webhooks any more: payments are manual UPI).
  app.use('/v1', publicIntegrationRoutes());
  app.use(express.json({ limit: '1mb' }));

  app.use((req, _res, next) => {
    logger.debug({ reqId: req.id, method: req.method, path: req.path }, 'request');
    next();
  });

  app.get('/health', async (_req, res) => {
    const { relayStatus } = await import('./services/llm.js');
    res.json({ ok: true, db: mongoose.connection.readyState === 1 ? 'up' : 'down', ai: config.aiConfigured ? 'configured' : 'not_configured', ai_relay: await relayStatus() });
  });

  const v1 = express.Router();
  v1.use(limits.global());
  v1.use(platformStateFresh()); // admin list + Test/Production mode, cached ~15 s
  v1.use(canaryRoutes()); // OOB canary receiver, no session (token is the secret)
  v1.use(signedRoutes()); // signature-checked downloads, no session
  v1.use(exportDownloadRoutes());
  v1.use(authRoutes()); // has its own per-route auth
  v1.use(publicFeedRoutes()); // the public Feed showcase, no session
  v1.use(requireAuth());
  v1.use(showcaseRoutes()); // before accountRoutes: owns GET /feed now
  v1.use(accountRoutes());
  v1.use(avatarRoutes()); // per-user B0SS avatar (Cycle 22), owner-only
  v1.use(fileRoutes());
  v1.use(findingsRoutes());
  v1.use(onboardingRoutes());
  v1.use(chatRoutes());
  v1.use(huntActionRoutes()); // Cycle 25 proactive options + recovery (owner/admin)
  v1.use(agentRoutes());
  v1.use(armoryRoutes());
  v1.use(integrationRoutes());
  v1.use(adminUsageRoutes());
  v1.use(platformRoutes());
  v1.use(dataRoutes());
  v1.use(voiceRoutes());
  v1.use(adminRoutes());
  v1.use(adminAnalyticsRoutes());
  app.use('/v1', v1);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
