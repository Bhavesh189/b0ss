/**
 * /connectors, /wallet, /payments/webhook/* and /permissions (toggles live in
 * settings.js; the grants list is here with the connectors they belong to).
 *
 * The webhook routes are public (the gateway calls them) and are mounted
 * BEFORE express.json() in app.js so the raw body is available for signature
 * checks. They verify the signature and never trust the client.
 */
import express, { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors, AppError } from '../lib/errors.js';
import { isAdminUser } from '../lib/controlToken.js';
import { isTestMode, platformMode } from '../services/platformState.js';
import { validate } from '../middleware/validate.js';
import { requireFullAccount } from '../middleware/auth.js';
import * as integrations from '../services/integrations.js';

/** Public routes: webhooks (raw body) + OAuth callbacks (browser redirects). */
export function publicIntegrationRoutes() {
  const r = Router();
  // Raw body for webhooks: signatures are computed over the exact bytes the gateway sent.
  r.use('/payments/webhook/:provider', express.raw({ type: '*/*', limit: '1mb' }));
  r.post('/payments/webhook/:provider', asyncHandler(async (req, res) => {
    const provider = req.params.provider;
    if (!['razorpay', 'stripe'].includes(provider)) throw errors.notFound('Provider');
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
    const signature = req.get(provider === 'razorpay' ? 'x-razorpay-signature' : 'stripe-signature');
    // Answers 4xx on a bad signature so the gateway shows the failure in its dashboard.
    await integrations.handlePaymentWebhook(provider, raw, signature);
    res.json({ received: true });
  }));
  r.get('/connectors/:id/callback', asyncHandler(async (req, res) => {
    const url = await integrations.handleOAuthCallback(req.params.id, req.query);
    res.redirect(url);
  }));
  return r;
}

export function integrationRoutes() {
  const r = Router();

  // ---- connectors ----
  r.get('/connectors', asyncHandler(async (req, res) => {
    res.json(await integrations.listConnectors(req.userId));
  }));
  r.post('/connectors/:id/connect', requireFullAccount(), validate({
    params: z.object({ id: z.string().regex(/^[a-z_]+$/) }),
    body: z.object({ redirectUri: z.string().url().max(2000).optional() }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await integrations.connectConnector(req.userId, req.params.id, req.body));
  }));
  r.delete('/connectors/:id', validate({ params: z.object({ id: z.string().regex(/^[a-z_]+$/) }) }), asyncHandler(async (req, res) => {
    await integrations.disconnectConnector(req.userId, req.params.id);
    res.status(204).end();
  }));

  // ---- wallet ----
  r.get('/wallet', asyncHandler(async (req, res) => {
    const wallet = await integrations.getWallet(req.user);
    // Test mode: no top-ups for normal users (nobody pays for messages that won't open).
    const closed = isTestMode() && !isAdminUser(req.user);
    res.json({ ...wallet, platformMode: platformMode(), topupsOpen: !closed && wallet.paymentsAvailable });
  }));
  r.post('/wallet/topups', requireFullAccount(), validate({
    body: z.object({ packId: z.string().max(40) }).strict(),
  }), asyncHandler(async (req, res) => {
    if (isTestMode() && !isAdminUser(req.user)) {
      throw new AppError(403, 'test_mode', 'B0SS is in testing right now. Top-ups open at launch.');
    }
    res.status(201).json(await integrations.createTopup(req.userId, req.body));
  }));
  r.get('/wallet/topups/:topupId', validate({ params: z.object({ topupId: z.string().regex(/^[a-f0-9]{24}$/) }) }), asyncHandler(async (req, res) => {
    res.json(await integrations.getTopup(req.userId, req.params.topupId));
  }));
  r.get('/wallet/transactions', validate({ query: z.object({ cursor: z.string().max(500).optional(), limit: z.string().max(4).optional() }) }), asyncHandler(async (req, res) => {
    res.json(await integrations.listTransactions(req.userId, req.query));
  }));

  return r;
}
