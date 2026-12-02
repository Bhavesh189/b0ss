/**
 * /admin/usage — the Admin page "Usage" tab: AI spend vs the platform budget,
 * revenue from token packs, spend per day / per model, and top spenders.
 * Admins are the accounts listed in ADMIN_EMAILS. Mounted after requireAuth().
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { getAdminUsage } from '../services/metering.js';
import { isAdminUser } from '../lib/controlToken.js';

export function adminUsageRoutes() {
  const r = Router();
  r.get('/admin/usage', validate({ query: z.object({ days: z.string().regex(/^\d{1,3}$/).optional() }) }), asyncHandler(async (req, res) => {
    if (!isAdminUser(req.user)) throw errors.forbidden('Admins only');
    const days = Math.min(90, Math.max(7, Number(req.query.days ?? 30)));
    res.json(await getAdminUsage({ days }));
  }));
  return r;
}
