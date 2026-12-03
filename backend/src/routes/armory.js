/**
 * /armory — linked bug bounty platforms.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { limits } from '../middleware/rateLimit.js';
import { requireFullAccount } from '../middleware/auth.js';
import * as armory from '../services/armory.js';

const platformParam = z.object({ platform: z.string().regex(/^[a-z]+$/) });
const pageQuery = z.object({ platform: z.string().max(30).optional(), cursor: z.string().max(500).optional(), limit: z.string().max(4).optional() });

export function armoryRoutes() {
  const r = Router();

  r.get('/armory/platforms', asyncHandler(async (req, res) => {
    res.json(await armory.listPlatforms(req.userId));
  }));

  r.post('/armory/platforms/:platform/connect', requireFullAccount(), limits.sensitive(), validate({
    params: platformParam,
    body: z.object({ credentials: z.record(z.string(), z.string().min(1).max(2000)) }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await armory.connectPlatform(req.userId, req.params.platform, req.body.credentials));
  }));

  r.post('/armory/platforms/:platform/test', limits.sensitive(), validate({
    params: platformParam,
    body: z.object({}).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await armory.testPlatform(req.userId, req.params.platform));
  }));

  // Optional username + password (Bugcrowd). Write-only: it is never read back.
  r.put('/armory/platforms/:platform/login', requireFullAccount(), limits.sensitive(), validate({
    params: platformParam,
    body: z.object({ username: z.string().min(1).max(320), password: z.string().min(1).max(500) }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await armory.savePlatformLogin(req.userId, req.params.platform, req.body));
  }));

  r.delete('/armory/platforms/:platform/login', validate({ params: platformParam }), asyncHandler(async (req, res) => {
    await armory.deletePlatformLogin(req.userId, req.params.platform);
    res.status(204).end();
  }));

  r.delete('/armory/platforms/:platform', validate({ params: platformParam }), asyncHandler(async (req, res) => {
    await armory.disconnectPlatform(req.userId, req.params.platform);
    res.status(204).end();
  }));

  r.get('/armory/programs', validate({ query: pageQuery }), asyncHandler(async (req, res) => {
    res.json(await armory.listPrograms(req.userId, req.query));
  }));

  r.get('/armory/programs/:id', validate({ params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) }) }), asyncHandler(async (req, res) => {
    res.json(await armory.getProgram(req.userId, req.params.id));
  }));

  r.get('/armory/reports', validate({ query: pageQuery }), asyncHandler(async (req, res) => {
    res.json(await armory.listReports(req.userId, req.query));
  }));

  r.get('/armory/reports/:id', validate({ params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) }) }), asyncHandler(async (req, res) => {
    res.json(await armory.getReport(req.userId, req.params.id));
  }));

  return r;
}
