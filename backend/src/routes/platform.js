/**
 * /platform/reports — reports B0SS drafted or filed on HackerOne / Bugcrowd,
 * with triage activity and reply drafts. Sending always goes through an
 * approval card (see services/platform.js); there is no "send" route here.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { PlatformSubmission } from '../db/models/billing.js';
import * as platform from '../services/platform.js';

const idParam = { params: z.object({ reportId: z.string().regex(/^[a-f0-9]{24}$/) }) };

export function platformRoutes() {
  const r = Router();
  r.get('/platform/reports', asyncHandler(async (req, res) => {
    res.json({ items: await platform.listSubmissions(req.userId, { limit: 50 }) });
  }));
  r.get('/platform/reports/:reportId', validate(idParam), asyncHandler(async (req, res) => {
    const sub = await PlatformSubmission.findOne({ _id: req.params.reportId, userId: req.userId }).lean();
    if (!sub) throw errors.notFound('Report');
    res.json(platform.toSubmission(sub));
  }));
  r.post('/platform/reports/:reportId/refresh', validate(idParam), asyncHandler(async (req, res) => {
    const sub = await PlatformSubmission.findOne({ _id: req.params.reportId, userId: req.userId }).lean();
    if (!sub) throw errors.notFound('Report');
    res.json((await platform.refreshSubmission(req.userId, sub, { notifyUser: false })).submission);
  }));
  r.patch('/platform/reports/:reportId', validate({
    ...idParam,
    body: z.object({
      title: z.string().min(3).max(250).optional(),
      body: z.string().min(10).max(60000).optional(),
      impact: z.string().max(20000).optional(),
      severity: z.enum(['none', 'low', 'medium', 'high', 'critical']).optional(),
      cvssVector: z.string().max(200).optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await platform.updateDraft(req.userId, req.params.reportId, req.body));
  }));
  return r;
}
