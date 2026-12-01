/**
 * /auth/* and /me/* — sign up, sign in, sessions, profile and usage.
 */
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { LIMITS } from '../config/limits.js';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { limits } from '../middleware/rateLimit.js';
import * as accounts from '../services/accounts.js';
import { saveAvatar } from '../services/files.js';
import { getUsage } from '../services/usage.js';

const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(LIMITS.passwordMinChars, `must be at least ${LIMITS.passwordMinChars} characters`).max(LIMITS.passwordMaxChars);
const name = z.string().trim().min(1).max(LIMITS.nameChars);

const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: LIMITS.avatarBytes, files: 1 } });

export function authRoutes() {
  const r = Router();

  r.post('/auth/signup', limits.auth(), validate({ body: z.object({ name, email, password }) }), asyncHandler(async (req, res) => {
    res.status(201).json(await accounts.signup(req.body, req));
  }));

  r.post('/auth/login', limits.auth(), validate({ body: z.object({ email, password: z.string().min(1).max(LIMITS.passwordMaxChars) }) }), asyncHandler(async (req, res) => {
    res.json(await accounts.login(req.body, req));
  }));

  // Not used by the current frontend (its access tokens are long-lived), ready for when it is.
  r.post('/auth/refresh', limits.auth(), validate({ body: z.object({ refreshToken: z.string().min(10).max(200) }) }), asyncHandler(async (req, res) => {
    res.json(await accounts.refresh(req.body.refreshToken));
  }));

  r.post('/auth/logout', requireAuth(), asyncHandler(async (req, res) => {
    await accounts.logout(req.session);
    res.status(204).end();
  }));

  r.get('/me', requireAuth(), (req, res) => res.json(accounts.toUser(req.user)));

  r.patch('/me', requireAuth(), validate({ body: z.object({ name: name.optional(), email: email.optional() }).strict() }), asyncHandler(async (req, res) => {
    res.json(await accounts.updateProfile(req.user, req.body));
  }));

  r.post('/me/avatar', requireAuth(), limits.uploads(), avatarUpload.single('avatar'), asyncHandler(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: { code: 'validation', message: 'avatar is required', details: { field: 'avatar' } } });
    await saveAvatar(req.user, req.file);
    res.json(accounts.toUser(req.user));
  }));

  r.post('/me/password', requireAuth(), limits.sensitive(), validate({ body: z.object({ currentPassword: z.string().min(1).max(LIMITS.passwordMaxChars), newPassword: password }) }), asyncHandler(async (req, res) => {
    await accounts.changePassword(req.user, req.session, req.body);
    res.status(204).end();
  }));

  r.get('/me/sessions', requireAuth(), asyncHandler(async (req, res) => {
    res.json({ items: await accounts.listSessions(req.userId, req.session._id) });
  }));

  r.delete('/me/sessions/:id', requireAuth(), validate({ params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) }) }), asyncHandler(async (req, res) => {
    await accounts.revokeSession(req.userId, req.params.id);
    res.status(204).end();
  }));

  r.post('/me/sessions/revoke-others', requireAuth(), asyncHandler(async (req, res) => {
    await accounts.revokeOtherSessions(req.userId, req.session._id);
    res.status(204).end();
  }));

  r.get('/me/usage', requireAuth(), asyncHandler(async (req, res) => {
    res.json(await getUsage(req.user));
  }));

  return r;
}
