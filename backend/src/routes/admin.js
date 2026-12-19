/**
 * /admin/platform — the owner's switches in the Admin panel:
 *   GET    /admin/hunt-logs/:userId/:chatId  structured hunt log + spend for one hunt
 *   GET    /admin/platform                 mode + owners + granted admins
 *   PUT    /admin/platform/mode            { mode: 'test' | 'production' }
 *   PUT    /admin/platform/limits          { testMessageLimit?: 1..1000, freeMessageLimit?: 0..1000,
 *                                           guestTokenCap?: 0..100M, freeTokenCap?: 0..100M,
 *                                           perMessageTokenCap?: 0..100M, maxAccountsPerDevice?: 1..100 }
 *                                           messages per account in test mode / free in production,
 *                                           lifetime free-token caps and the per-device account limit
 *   POST   /admin/users/:id/block          block any user (never an admin or yourself)
 *   POST   /admin/users/:id/unblock        approve / restore a blocked user
 *   POST   /admin/users/:id/grant-tokens   { amount: 1..10,000,000 } credit tokens (audited)
 *   POST   /admin/users/bulk-delete        { userIds: [...] } remove same-device accounts (never admins/self)
 *   GET    /admin/health                   read-only server health (Oracle VM)
 *   POST   /admin/platform/admins          { email }  grant admin
 *   DELETE /admin/platform/admins/:email   revoke a granted admin
 *   GET    /admin/payments?status=pending|approved|rejected|all&q=   manual UPI payments
 *                                   (q = Payment ID, UTR, email, name or account id; searches all statuses)
 *   POST   /admin/payments/:id/approve     credit the pack's tokens (exactly once)
 *   POST   /admin/payments/:id/reject      { note? } payment not found in the bank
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
import { publicState, setMode, setLimits, setGovernorConfig, grantAdmin, revokeAdmin, validAdminEmail, MODES, MAX_TEST_LIMIT, MAX_TOKEN_CAP, MAX_ACCOUNTS_PER_DEVICE, MAX_ADMINS } from '../services/platformState.js';
import { applyGovernorConfig, governorStatusForHosts } from '../services/tools.js';
import { blockUser, unblockUser, deleteAbuseAccounts } from '../services/abuse.js';
import { adminUserDetail } from '../services/activity.js';
import { User } from '../db/models/account.js';
import { queueHealth } from '../services/jobs.js';
import { serverHealth } from '../services/serverHealth.js';
import { adminListPayments, reviewPayment, grantTokens, MAX_TOKEN_GRANT } from '../services/payments.js';
import { readHuntLog, huntLogForViewer } from '../services/huntLog.js';
import { chatSpend } from '../services/metering.js';
import { parseBoundedLimit } from '../lib/pagination.js';

export function adminRoutes() {
  const r = Router();
  const adminOnly = (req, _res, next) => (isAdminUser(req.user) ? next() : next(errors.forbidden('Admins only')));
  const actor = (req) => String(req.user.googleEmail || req.user.email).toLowerCase();

  /** Owners + granted admins, each with whether an account already uses that Google address. */
  async function stateWithAccounts() {
    const state = publicState();
    // One row per email, owners first: a stored grant duplicating an
    // owner never renders a second, removable row, and the list stays
    // bounded (frontend MAX_ADMINS). Emails/grantedBy/grantedAt already
    // coerce in platformState; the account name coerces here (account
    // maxlength 60) so object/unbounded names never reach the client.
    const rows = [];
    const seen = new Set();
    const addRow = (email, extra) => {
      if (rows.length >= MAX_ADMINS || seen.has(email)) return;
      seen.add(email);
      rows.push({ email, ...extra });
    };
    for (const email of state.owners) addRow(email, { owner: true, grantedBy: null, grantedAt: null });
    for (const a of state.admins) addRow(a.email, { owner: false, grantedBy: a.grantedBy, grantedAt: a.grantedAt });
    const emails = rows.map((r) => r.email);
    const accounts = emails.length
      ? await User.find({ googleEmail: { $in: emails }, isGuest: { $ne: true } }, { googleEmail: 1, name: 1 }).lean()
      : [];
    const byEmail = new Map();
    for (const u of accounts) {
      if (typeof u.googleEmail === 'string' && seen.has(u.googleEmail) && !byEmail.has(u.googleEmail)) {
        byEmail.set(u.googleEmail, u);
      }
    }
    const nameOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 60) : null);
    return {
      mode: state.mode,
      testMessageLimit: state.testMessageLimit,
      freeMessageLimit: state.freeMessageLimit,
      guestTokenCap: state.guestTokenCap,
      freeTokenCap: state.freeTokenCap,
      perMessageTokenCap: state.perMessageTokenCap,
      maxAccountsPerDevice: state.maxAccountsPerDevice,
      modeChangedAt: state.modeChangedAt,
      modeChangedBy: state.modeChangedBy,
      admins: rows.map((r) => ({
        email: r.email,
        name: nameOrNull(byEmail.get(r.email)?.name),
        active: byEmail.has(r.email),
        owner: r.owner,
        grantedBy: r.grantedBy,
        grantedAt: r.grantedAt,
      })),
    };
  }

  // Read-only: nothing here can stop or restart the server (it runs non-stop).
  r.get('/admin/health', adminOnly, asyncHandler(async (_req, res) => {
    res.json(await serverHealth({ queue: await queueHealth().catch(() => null) }));
  }));

  // Structured hunt log (Bhavesh, 2026-12-03): one JSONL line per agent step
  // for a hunt, plus what that hunt spent. Admin-only; the log never holds
  // message text or secrets (args are redacted at write time).
  r.get('/admin/hunt-logs/:userId/:chatId', adminOnly, validate({
    params: z.object({
      userId: z.string().regex(/^[0-9a-fA-F]{24}$/),
      chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
    }),
    query: z.object({ limit: z.string().max(4).optional() }),
  }), asyncHandler(async (req, res) => {
    const limit = parseBoundedLimit(req.query.limit, { fallback: 1000, max: 9999 });
    const [entries, spend] = await Promise.all([
      readHuntLog(req.params.userId, req.params.chatId, { limit }),
      chatSpend(req.params.userId, req.params.chatId),
    ]);
    res.json({ entries: huntLogForViewer(entries, 'admin'), spend });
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
      guestTokenCap: z.number().int().min(0).max(MAX_TOKEN_CAP).optional(),
      freeTokenCap: z.number().int().min(0).max(MAX_TOKEN_CAP).optional(),
      perMessageTokenCap: z.number().int().min(0).max(MAX_TOKEN_CAP).optional(),
      maxAccountsPerDevice: z.number().int().min(1).max(MAX_ACCOUNTS_PER_DEVICE).optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    await setLimits(req.body);
    const label = { testMessageLimit: 'test', freeMessageLimit: 'free', guestTokenCap: 'guest cap', freeTokenCap: 'free cap', perMessageTokenCap: 'per-message cap', maxAccountsPerDevice: 'per-device' };
    const keys = Object.entries(req.body).map(([k, v]) => `${label[k] ?? k}:${v}`);
    await recordActivity(req.user._id, 'mode_changed', { meta: { keys } });
    res.json(await stateWithAccounts());
  }));

  // Noise-governor tuning (Cycle 24): bounded config, clamped in code
  // (brakes GOVERNOR_CONFIG_RANGES) + audit entry in platform state and
  // the activity log. Values outside the safe ranges clamp — tuning can
  // never disable the per-host brake. Applies live to the shared governor.
  r.put('/admin/platform/governor', adminOnly, limits.sensitive(), validate({
    body: z.object({
      capacity: z.number().min(0).max(100000).optional(),
      refillPerSec: z.number().min(0).max(100000).optional(),
      baseBackoffMs: z.number().min(0).max(100000000).optional(),
      maxBackoffMs: z.number().min(0).max(100000000).optional(),
      waitBudgetMs: z.number().min(0).max(100000000).optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    const state = await setGovernorConfig(req.body, actor(req));
    const applied = applyGovernorConfig();
    applied.clamped = applied.clamped
      || Object.entries(req.body).some(([k, v]) => Number(v) !== applied.after[k]);
    await recordActivity(req.user._id, 'governor_config', {
      meta: {
        keys: Object.entries(applied.after).map(([k, v]) => `${k}:${v}`),
        governor: applied.clamped ? 'clamped' : 'applied',
      },
    });
    res.json({ ...state, governorApplied: applied.after, governorClamped: applied.clamped });
  }));

  r.get('/admin/platform/governor', adminOnly, validate({
    query: z.object({ hosts: z.string().max(2000).optional() }).strict(),
  }), asyncHandler(async (req, res) => {
    const hosts = String(req.query.hosts ?? '').split(',').map((h) => h.trim()).filter(Boolean);
    res.json({ ...publicState(), governorStatus: governorStatusForHosts(hosts, { admin: true }) });
  }));

  // ---- Users: block / approve / bulk-remove same-device accounts ----
  const userIdParam = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) });
  r.post('/admin/users/:id/grant-tokens', adminOnly, limits.sensitive(), validate({
    params: userIdParam,
    body: z.object({ amount: z.number().int().min(1).max(MAX_TOKEN_GRANT) }).strict(),
  }), asyncHandler(async (req, res) => {
    const out = await grantTokens(req.user, req.params.id, { amount: req.body.amount });
    res.json({ ...(await adminUserDetail(req.params.id)), granted: out.granted, credits: out.credits });
  }));
  r.post('/admin/users/:id/block', adminOnly, limits.sensitive(), validate({
    params: userIdParam,
    body: z.object({ reason: z.string().max(200).optional() }).strict(),
  }), asyncHandler(async (req, res) => {
    const user = await blockUser(req.user, req.params.id, { reason: 'admin' });
    if (!user) throw errors.notFound('User');
    res.json(await adminUserDetail(req.params.id));
  }));
  r.post('/admin/users/:id/unblock', adminOnly, limits.sensitive(), validate({ params: userIdParam }), asyncHandler(async (req, res) => {
    const user = await unblockUser(req.user, req.params.id);
    if (!user) throw errors.notFound('User');
    res.json(await adminUserDetail(req.params.id));
  }));
  r.post('/admin/users/bulk-delete', adminOnly, limits.sensitive(), validate({
    body: z.object({ userIds: z.array(z.string().regex(/^[a-f0-9]{24}$/)).min(1).max(100) }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await deleteAbuseAccounts(req.user, req.body.userIds));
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

  // ---- Payments (manual UPI): check the bank app, then approve or reject ----
  r.get('/admin/payments', adminOnly, validate({
    query: z.object({ status: z.enum(['pending', 'approved', 'rejected', 'all']).optional(), q: z.string().max(100).optional(), cursor: z.string().max(500).optional(), limit: z.string().max(4).optional() }),
  }), asyncHandler(async (req, res) => {
    res.json(await adminListPayments(req.query));
  }));
  const paymentId = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) });
  r.post('/admin/payments/:id/approve', adminOnly, validate({ params: paymentId }), asyncHandler(async (req, res) => {
    res.json(await reviewPayment(req.user, req.params.id, { decision: 'approve' }));
  }));
  r.post('/admin/payments/:id/reject', adminOnly, validate({
    params: paymentId,
    body: z.object({ note: z.string().max(300).optional() }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await reviewPayment(req.user, req.params.id, { decision: 'reject', note: req.body?.note }));
  }));

  return r;
}
