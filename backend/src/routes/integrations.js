/**
 * /connectors, /wallet and /permissions (toggles live in
 * settings.js; the grants list is here with the connectors they belong to).
 *
 * Payments are manual UPI (no gateway, no webhooks): see services/payments.js.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors, AppError } from '../lib/errors.js';
import { isAdminUser } from '../lib/controlToken.js';
import { isTestMode, platformMode } from '../services/platformState.js';
import { validate } from '../middleware/validate.js';
import { limits } from '../middleware/rateLimit.js';
import { requireFullAccount } from '../middleware/auth.js';
import * as integrations from '../services/integrations.js';

/** Public routes: OAuth callbacks (browser redirects). */
export function publicIntegrationRoutes() {
  const r = Router();
  // There are no payment webhooks any more: payments are manual UPI, approved in Admin.
  // Mounted before the global limiter, so: own rate-limit bucket, and
  // params/query validated to plain bounded strings (an object-shaped
  // ?state[$gt]= must never reach the state lookup). code/state stay
  // optional — a provider error redirect has no code and should land
  // back in the app with status=error, not a 400 page.
  r.get('/connectors/:id/callback', limits.oauthCallback(), validate({
    params: z.object({ id: z.string().regex(/^[a-z_]+$/) }),
    query: z.object({ code: z.string().max(2048).optional(), state: z.string().max(200).optional() }),
  }), asyncHandler(async (req, res) => {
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
  r.post('/connectors/:id/confirm', requireFullAccount(), validate({
    params: z.object({ id: z.string().regex(/^[a-z_]+$/) }),
    body: z.object({ pending: z.string().min(8).max(200) }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await integrations.confirmConnector(req.userId, req.params.id, req.body));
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
    body: z.object({ packId: z.string().max(40), region: z.string().max(4).optional() }).strict(),
  }), asyncHandler(async (req, res) => {
    if (isTestMode() && !isAdminUser(req.user)) {
      throw new AppError(403, 'test_mode', 'B0SS is in testing right now. Top-ups open at launch.');
    }
    res.status(201).json(await integrations.createTopup(req.userId, req.body));
  }));
  r.get('/wallet/topups/:topupId', validate({ params: z.object({ topupId: z.string().regex(/^[a-f0-9]{24}$/) }) }), asyncHandler(async (req, res) => {
    res.json(await integrations.getTopup(req.userId, req.params.topupId));
  }));
  // After paying by UPI: the 12-digit UPI transaction id (UTR). -> pending_review.
  r.post('/wallet/topups/:topupId/submit', requireFullAccount(), validate({
    params: z.object({ topupId: z.string().regex(/^[a-f0-9]{24}$/) }),
    body: z.object({ utr: z.string().max(40) }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await integrations.submitPayment(req.userId, req.params.topupId, req.body));
  }));
  r.get('/wallet/transactions', validate({ query: z.object({ cursor: z.string().max(500).optional(), limit: z.string().max(4).optional() }) }), asyncHandler(async (req, res) => {
    res.json(await integrations.listTransactions(req.userId, req.query));
  }));

  return r;
}
