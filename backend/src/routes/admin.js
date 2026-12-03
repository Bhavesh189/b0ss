/**
 * /admin/platform — the owner's switches in the Admin panel:
 *   GET    /admin/platform                 mode + owners + granted admins
 *   PUT    /admin/platform/mode            { mode: 'test' | 'production' }
 *   PUT    /admin/platform/limits          { testMessageLimit?: 1..1000, freeMessageLimit?: 0..1000 }
 *                                           messages per account in test mode / free in production
 *   GET    /admin/health                   read-only server health (Oracle VM)
 *   POST   /admin/platform/admins          { email }  grant admin
 *   DELETE /admin/platform/admins/:email   revoke a granted admin
 *
 * Mounted after requireAuth(). Every route re-checks isAdminUser on the
 * server (Google-verified email): the frontend hiding a button is never the
 * protection. Owners (ADMIN_EMAILS on the host) can't be removed here.
 * Grants, revokes and mode changes go into the activity log.
 *
 * The old server On/Off control (laptop controller + control tokens) is gone:
 * the server runs non-stop on Oracle.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors, AppError } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { limits } from '../middleware/rateLimit.js';
import { isAdminUser } from '../lib/controlToken.js';
import { recordActivity } from '../services/activity.js';
import { publicState, setMode, setLimits, grantAdmin, revokeAdmin, validAdminEmail, MODES, MAX_TEST_LIMIT } from '../services/platformState.js';
import { User } from '../db/models/account.js';
import os from 'node:os';
import fs from 'node:fs/promises';
import { mongoose } from '../db/mongo.js';
import { config } from '../config/env.js';
import { queueHealth } from '../services/jobs.js';

const STARTED_AT = Date.now();

/** Container memory limit (cgroup v2 / v1), or null when unlimited/unknown. */
async function cgroupMemory() {
  const read = (p) => fs.readFile(p, 'utf8').then((v) => v.trim()).catch(() => null);
  const max = (await read('/sys/fs/cgroup/memory.max')) ?? (await read('/sys/fs/cgroup/memory/memory.limit_in_bytes'));
  const cur = (await read('/sys/fs/cgroup/memory.current')) ?? (await read('/sys/fs/cgroup/memory/memory.usage_in_bytes'));
  const limit = max && /^\d+$/.test(max) && Number(max) < 2 ** 50 ? Number(max) : null;
  return { limitBytes: limit, usedBytes: cur && /^\d+$/.test(cur) ? Number(cur) : null };
}

async function diskFree(dir) {
  try {
    const s = await fs.statfs(dir);
    return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

export function adminRoutes() {
  const r = Router();
  const adminOnly = (req, _res, next) => (isAdminUser(req.user) ? next() : next(errors.forbidden('Admins only')));
  const actor = (req) => String(req.user.googleEmail || req.user.email).toLowerCase();

  /** Owners + granted admins, each with whether an account already uses that Google address. */
  async function stateWithAccounts() {
    const state = publicState();
    const emails = [...state.owners, ...state.admins.map((a) => a.email)];
    const accounts = emails.length
      ? await User.find({ googleEmail: { $in: emails }, isGuest: { $ne: true } }, { googleEmail: 1, name: 1 }).lean()
      : [];
    const byEmail = new Map(accounts.map((u) => [u.googleEmail, u]));
    const row = (email, extra) => ({ email, name: byEmail.get(email)?.name ?? null, active: byEmail.has(email), ...extra });
    return {
      mode: state.mode,
      testMessageLimit: state.testMessageLimit,
      freeMessageLimit: state.freeMessageLimit,
      modeChangedAt: state.modeChangedAt,
      modeChangedBy: state.modeChangedBy,
      admins: [
        ...state.owners.map((email) => row(email, { owner: true, grantedBy: null, grantedAt: null })),
        ...state.admins.map((a) => row(a.email, { owner: false, grantedBy: a.grantedBy, grantedAt: a.grantedAt })),
      ],
    };
  }

  // Read-only: nothing here can stop or restart the server (it runs non-stop).
  r.get('/admin/health', adminOnly, asyncHandler(async (_req, res) => {
    const mem = process.memoryUsage();
    const [container, disk, queue] = await Promise.all([cgroupMemory(), diskFree(config.DATA_DIR), queueHealth().catch(() => null)]);
    res.json({
      checkedAt: new Date().toISOString(),
      api: { ok: true, uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000), node: process.version, rssBytes: mem.rss, heapUsedBytes: mem.heapUsed },
      db: mongoose.connection.readyState === 1 ? 'up' : 'down',
      ai: config.aiConfigured ? 'configured' : 'not_configured',
      host: { cpus: os.cpus().length, load: os.loadavg().map((n) => Math.round(n * 100) / 100), totalMemBytes: os.totalmem(), freeMemBytes: os.freemem(), uptimeSec: Math.round(os.uptime()) },
      container,
      disk,
      queue,
    });
  }));

  r.get('/admin/platform', adminOnly, asyncHandler(async (_req, res) => {
    res.json(await stateWithAccounts());
  }));

  r.put('/admin/platform/mode', adminOnly, limits.sensitive(), validate({
    body: z.object({ mode: z.enum(MODES) }).strict(),
  }), asyncHandler(async (req, res) => {
    await setMode(req.body.mode, actor(req));
    await recordActivity(req.user._id, 'mode_changed', { meta: { mode: req.body.mode } });
    res.json(await stateWithAccounts());
  }));

  r.put('/admin/platform/limits', adminOnly, limits.sensitive(), validate({
    body: z.object({
      testMessageLimit: z.number().int().min(1).max(MAX_TEST_LIMIT).optional(),
      freeMessageLimit: z.number().int().min(0).max(MAX_TEST_LIMIT).optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    await setLimits(req.body);
    const keys = Object.entries(req.body).map(([k, v]) => `${k === 'testMessageLimit' ? 'test' : 'free'}:${v}`);
    await recordActivity(req.user._id, 'mode_changed', { meta: { keys } });
    res.json(await stateWithAccounts());
  }));

  r.post('/admin/platform/admins', adminOnly, limits.sensitive(), validate({
    body: z.object({ email: z.string().trim().max(254) }).strict(),
  }), asyncHandler(async (req, res) => {
    const email = req.body.email.toLowerCase();
    if (!validAdminEmail(email)) throw errors.validation('Enter a valid email address', { field: 'email' });
    const out = await grantAdmin(email, actor(req));
    if (out.added) await recordActivity(req.user._id, 'admin_granted', { meta: { email } });
    res.status(out.added ? 201 : 200).json(await stateWithAccounts());
  }));

  r.delete('/admin/platform/admins/:email', adminOnly, limits.sensitive(), asyncHandler(async (req, res) => {
    const email = String(req.params.email).trim().toLowerCase();
    if (!validAdminEmail(email)) throw errors.validation('Enter a valid email address', { field: 'email' });
    const out = await revokeAdmin(email);
    if (out.owner) throw new AppError(409, 'owner_admin', 'Owner admins come from the server settings and cannot be removed here.');
    if (out.removed) await recordActivity(req.user._id, 'admin_revoked', { meta: { email } });
    res.json(await stateWithAccounts());
  }));

  return r;
}
