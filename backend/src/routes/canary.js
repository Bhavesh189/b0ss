/**
 * OOB canary receiver (unauthenticated by necessity — the fetcher is
 * the target server/browser, not the user). Boring on purpose: no body
 * read, fixed tiny response, identical answer for unknown tokens so
 * the route is not a token oracle. See services/oobCanary.js.
 */
import express from 'express';
import { recordCanaryHit } from '../services/oobCanary.js';

export function canaryRoutes() {
  const r = express.Router();
  const handler = async (req, res) => {
    await recordCanaryHit(req.params.token, {
      method: req.method,
      suffix: req.params[0] ? `/${req.params[0]}` : '',
      queryKeys: Object.keys(req.query ?? {}),
      userAgent: req.get('user-agent') ?? '',
      sourceIp: req.ip ?? '',
    }).catch(() => false);
    res.status(200).json({ ok: true });
  };
  r.all('/canary/:token', handler);
  r.all('/canary/:token/*', handler);
  return r;
}
