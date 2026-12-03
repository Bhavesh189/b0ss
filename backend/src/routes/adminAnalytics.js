/**
 * /admin/stats, /admin/users, /admin/activity, /admin/export.csv, /admin/inbox
 * — the Admin page's Overview / Users / Activity / Inbox tabs. Served by this API (not the laptop
 * controller), so they work while the laptop is off. Admins are the accounts
 * listed in ADMIN_EMAILS; everyone else gets 403. Mounted after requireAuth().
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { isAdminUser } from '../lib/controlToken.js';
import { listInbox, setInboxStatus, inboxOpenCount } from '../services/supportInbox.js';
import { SUPPORT_STATUSES } from '../db/models/ops.js';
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
    const [stats, inboxOpen] = await Promise.all([adminStats({ days: Number(req.query.days ?? 30) }), inboxOpenCount()]);
    res.json({ ...stats, inboxOpen });
  }));

  r.get('/admin/users', adminOnly, validate({
    query: z.object({
      page: num,
      limit: num,
      q: z.string().max(80).optional(),
      type: z.enum(['guest', 'google', 'email', '']).optional(),
      deviceHash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
      blocked: z.enum(['true', 'false', '']).optional(),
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

  // Support inbox: feedback + reported issues + restore-access requests, newest first, cursor-paged.
  r.get('/admin/inbox', adminOnly, validate({
    query: z.object({
      type: z.enum(['all', 'feedback', 'issue', 'abuse']).optional(),
      status: z.enum(['all', ...SUPPORT_STATUSES]).optional(),
      cursor: z.string().max(500).optional(),
      limit: z.string().max(4).optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await listInbox(req.query));
  }));

  r.patch('/admin/inbox/:type/:id', adminOnly, validate({
    params: z.object({ type: z.enum(['feedback', 'issue', 'abuse']), id: z.string().regex(/^[a-f0-9]{24}$/i) }),
    body: z.object({ status: z.enum(SUPPORT_STATUSES) }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await setInboxStatus(req.params.type, req.params.id, req.body.status));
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
