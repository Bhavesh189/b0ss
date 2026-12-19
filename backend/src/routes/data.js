/**
 * /data — export, import memory, reset. Plus the signed export download.
 */
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { limits } from '../middleware/rateLimit.js';
import * as integrations from '../services/integrations.js';
import { getStore } from '../storage/userData.js';
import { verifySignedPath } from '../lib/crypto.js';

const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

export function dataRoutes() {
  const r = Router();

  r.post('/data/export', limits.exports(), asyncHandler(async (req, res) => {
    res.status(202).json(await integrations.requestExport(req.userId));
  }));

  r.get('/data/export/:exportId', validate({ params: z.object({ exportId: z.string().regex(/^[a-f0-9]{24}$/) }) }), asyncHandler(async (req, res) => {
    res.json(await integrations.getExport(req.userId, req.params.exportId));
  }));

  r.post('/data/import', limits.uploads(), importUpload.single('file'), asyncHandler(async (req, res) => {
    if (!req.file) throw errors.validation('file is required', { field: 'file' });
    res.json(await integrations.importMemory(req.userId, req.file.buffer));
  }));

  r.post('/data/reset', limits.sensitive(), validate({ body: z.object({ confirmation: z.string() }).strict() }), asyncHandler(async (req, res) => {
    if (req.body.confirmation !== 'RESET B0SS') throw errors.validation('Type "RESET B0SS" to confirm', { field: 'confirmation' });
    await integrations.resetData(req.userId);
    res.status(204).end();
  }));

  return r;
}

/** Signed export downloads (no bearer <redacted>; the URL itself is the credential, short-lived). */
export function exportDownloadRoutes() {
  const r = Router();
  r.get('/exports/:userId/:key', validate({
    params: z.object({ userId: z.string().regex(/^[a-f0-9]{24}$/), key: z.string().regex(/^export-\d+\.json$/) }),
    query: z.object({ exp: z.string().max(20), sig: z.string().max(100) }),
  }), asyncHandler(async (req, res) => {
    const path = `/exports/${req.params.userId}/${req.params.key}`;
    if (!verifySignedPath(path, req.query.exp, req.query.sig)) throw errors.forbidden('This download link has expired');
    const full = getStore().userPath(req.params.userId, `exports/${req.params.key}`);
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.set('X-Content-Type-Options', 'nosniff');
    res.type('application/json');
    res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(req.params.key)}`);
    res.sendFile(full, (err) => err && !res.headersSent && res.status(404).end());
  }));
  return r;
}
