/**
 * /admin/* — admin-only helpers for the server control panel.
 * Mounted after requireAuth(), so req.user is the signed-in account.
 */
import { Router } from 'express';
import { asyncHandler, errors } from '../lib/errors.js';
import { limits } from '../middleware/rateLimit.js';
import { isAdminUser, signControlToken } from '../lib/controlToken.js';

export function adminRoutes() {
  const r = Router();

  // The Admin page trades its session for a control token, then talks to the
  // laptop controller directly (which keeps working while this API is stopped).
  r.post('/admin/control-token', limits.sensitive(), asyncHandler(async (req, res) => {
    if (!isAdminUser(req.user)) throw errors.forbidden('Admins only');
    res.json(signControlToken(req.user));
  }));

  return r;
}
