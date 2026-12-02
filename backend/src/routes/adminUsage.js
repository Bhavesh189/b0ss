/**
 * /admin/usage — the Admin page "Usage" tab: AI spend vs the platform budget,
 * revenue from token packs, spend per day / per model, and top spenders.
 * Admins are the accounts listed in ADMIN_EMAILS. Mounted after requireAuth().
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { getAdminUsage, adminUsageCsv } from '../services/metering.js';
import { isAdminUser } from '../lib/controlToken.js';

export function adminUsageRoutes() {
  const r = Router();
  r.get('/admin/usage', validate({ query: z.object({ days: z.string().regex(/^\d{1,3}$/).optional() }) }), asyncHandler(async (req, res) => {
    if (!isAdminUser(req.user)) throw errors.forbidden('Admins only');
    const days = Math.min(90, Math.max(7, Number(req.query.days ?? 30)));
    res.json(await getAdminUsage({ days }));
  }));
  // Per-user usage as CSV (days=0 = all time still kept in the event log).
  r.get('/admin/usage.csv', validate({ query: z.object({ days: z.string().regex(/^\d{1,3}$/).optional() }) }), asyncHandler(async (req, res) => {
    if (!isAdminUser(req.user)) throw errors.forbidden('Admins only');
    const days = Math.min(400, Math.max(0, Number(req.query.days ?? 30)));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="b0ss-ai-usage-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.set('Cache-Control', 'no-store');
    res.send(await adminUsageCsv({ days }));
  }));
  return r;
}
