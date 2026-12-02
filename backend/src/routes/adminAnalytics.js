/**
 * /admin/stats, /admin/users, /admin/activity, /admin/export.csv — the Admin
 * page's Overview / Users / Activity tabs. Served by this API (not the laptop
 * controller), so they work while the laptop is off. Admins are the accounts
 * listed in ADMIN_EMAILS; everyone else gets 403. Mounted after requireAuth().
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { isAdminUser } from '../lib/controlToken.js';
import { ACTIVITY_TYPES, adminActivity, adminExportCsv, adminStats, adminUserDetail, adminUsers } from '../services/activity.js';

const num = z.string().regex(/^\d{1,4}$/).optional();
const isoDate = z.string().max(40).refine((v) => !Number.isNaN(new Date(v).getTime()), 'must be a date').optional();

function adminOnly(req, _res, next) {
  if (!isAdminUser(req.user)) return next(errors.forbidden('Admins only'));
  return next();
}

export function adminAnalyticsRoutes() {
  const r = Router();

  r.get('/admin/stats', adminOnly, validate({ query: z.object({ days: z.enum(['7', '30', '90']).optional() }).strict() }), asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await adminStats({ days: Number(req.query.days ?? 30) }));
  }));

  r.get('/admin/users', adminOnly, validate({
    query: z.object({
      page: num,
      limit: num,
      q: z.string().max(80).optional(),
      type: z.enum(['guest', 'google', 'email', '']).optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await adminUsers(req.query));
  }));

  r.get('/admin/users/:id', adminOnly, validate({ params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i) }) }), asyncHandler(async (req, res) => {
    const detail = await adminUserDetail(req.params.id);
    if (!detail) throw errors.notFound('User');
    res.set('Cache-Control', 'no-store');
    res.json(detail);
  }));

  r.get('/admin/activity', adminOnly, validate({
    query: z.object({
      page: num,
      limit: num,
      type: z.enum([...ACTIVITY_TYPES, '']).optional(),
      from: isoDate,
      to: isoDate,
      userId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await adminActivity(req.query));
  }));

  r.get('/admin/export.csv', adminOnly, asyncHandler(async (_req, res) => {
    const csv = await adminExportCsv();
    const stamp = new Date().toISOString().slice(0, 10);
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="b0ss-users-${stamp}.csv"`,
      'Cache-Control': 'no-store',
    });
    res.send(csv);
  }));

  return r;
}
