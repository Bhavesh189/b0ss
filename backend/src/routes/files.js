/**
 * /files — the Library — plus signed download routes (no bearer header needed).
 */
import { Router } from 'express';
import fs from 'node:fs';
import multer from 'multer';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { LIMITS } from '../config/limits.js';
import { validate } from '../middleware/validate.js';
import { limits } from '../middleware/rateLimit.js';
import * as files from '../services/files.js';
import * as workspace from '../services/workspaceBrowser.js';
import { reportLanguageStatus, setReportLanguage, isReportPath } from '../services/reportLanguage.js';
import { userData } from '../storage/userData.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: LIMITS.fileBytes, files: 1 } });

export function fileRoutes() {
  const r = Router();
  r.get('/files', validate({ query: z.object({ q: z.string().max(200).optional(), cursor: z.string().max(500).optional(), limit: z.string().max(4).optional(), chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional(), category: z.string().max(20).optional() }) }), asyncHandler(async (req, res) => {
    res.json(await files.listFiles(req.userId, req.query));
  }));
  r.post('/files', limits.uploads(), upload.single('file'), asyncHandler(async (req, res) => {
    if (!req.file) throw errors.validation('file is required', { field: 'file' });
    res.status(201).json(await files.saveUpload(req.userId, req.file));
  }));
  r.delete('/files/:fileId', validate({ params: z.object({ fileId: z.string().regex(/^file_[A-Za-z0-9_-]+$/) }) }), asyncHandler(async (req, res) => {
    await files.deleteFile(req.userId, req.params.fileId);
    res.status(204).end();
  }));
  r.get('/files/:fileId/preview', validate({ params: z.object({ fileId: z.string().regex(/^file_[A-Za-z0-9_-]+$/) }) }), asyncHandler(async (req, res) => {
    res.json(await files.previewText(req.userId, req.params.fileId));
  }));
  // Cycle 21 report language: available languages + active language +
  // translations (stale flags), and triggering a translation. Owner-only
  // by construction — paths/files resolve inside the session user's own
  // workspace/collection, so another user's report is a 404.
  const reportPathQuery = z.object({ path: z.string().min(1).max(500) });
  r.get('/workspace/report-language', validate({ query: reportPathQuery }), asyncHandler(async (req, res) => {
    if (!isReportPath(req.query.path)) throw errors.validation('That file is not a report', { field: 'path' });
    res.json(await reportLanguageStatus(req.userId, req.query.path));
  }));
  r.post('/workspace/report-language', limits.messages(), validate({
    body: z.object({ path: z.string().min(1).max(500), language: z.string().trim().min(2).max(40) }).strict(),
  }), asyncHandler(async (req, res) => {
    if (!isReportPath(req.body.path)) throw errors.validation('That file is not a report', { field: 'path' });
    res.json(await setReportLanguage(req.userId, req.body.path, req.body.language));
  }));
  r.get('/files/:fileId/report-language', validate({ params: z.object({ fileId: z.string().regex(/^file_[A-Za-z0-9_-]+$/) }) }), asyncHandler(async (req, res) => {
    const meta = await userData(req.userId).files.get(req.params.fileId);
    if (!meta || !isReportPath(meta.workspacePath ?? '')) throw errors.notFound('Report');
    res.json(await reportLanguageStatus(req.userId, meta.workspacePath, { chatId: meta.chatId ?? null }));
  }));
  r.post('/files/:fileId/report-language', limits.messages(), validate({
    params: z.object({ fileId: z.string().regex(/^file_[A-Za-z0-9_-]+$/) }),
    body: z.object({ language: z.string().trim().min(2).max(40) }).strict(),
  }), asyncHandler(async (req, res) => {
    const meta = await userData(req.userId).files.get(req.params.fileId);
    if (!meta || !isReportPath(meta.workspacePath ?? '')) throw errors.notFound('Report');
    res.json(await setReportLanguage(req.userId, meta.workspacePath, req.body.language, { chatId: meta.chatId ?? null }));
  }));

  // Per-click signed download URL (the frontend fetches this, then opens the URL).
  r.get('/files/:fileId/download', validate({ params: z.object({ fileId: z.string().regex(/^file_[A-Za-z0-9_-]+$/) }) }), asyncHandler(async (req, res) => {
    res.json(await files.downloadUrl(req.userId, req.params.fileId));
  }));

  // "All files": the user's whole agent workspace, read-only. Paths are
  // validated again (and traversal-checked) in the service.
  const wsPath = z.string().max(500).optional();
  r.get('/workspace/files', validate({ query: z.object({ path: wsPath, cursor: z.string().max(200).optional(), limit: z.string().max(4).optional() }) }), asyncHandler(async (req, res) => {
    res.json(await workspace.listWorkspace(req.userId, req.query));
  }));
  r.get('/workspace/download', validate({ query: z.object({ path: z.string().min(1).max(500) }) }), asyncHandler(async (req, res) => {
    res.json(await workspace.workspaceDownloadUrl(req.userId, req.query.path));
  }));
  r.get('/workspace/preview', validate({ query: z.object({ path: z.string().min(1).max(500) }) }), asyncHandler(async (req, res) => {
    res.json(await workspace.previewWorkspaceText(req.userId, req.query.path));
  }));
  // The in-chat file viewer: the raw bytes of one of YOUR workspace files
  // (bearer session, so another user's path simply isn't there -> 404).
  // `limit` = first N bytes only (text previews are capped in the viewer).
  r.get('/workspace/content', validate({ query: z.object({ path: z.string().min(1).max(500), limit: z.string().regex(/^\d{1,9}$/).optional() }) }), asyncHandler(async (req, res) => {
    const file = await workspace.openWorkspaceContent(req.userId, req.query.path, { limit: req.query.limit });
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    res.type(file.mimeType);
    if (file.end < 0) return res.status(200).end();
    res.set('Content-Length', String(file.end + 1));
    const stream = fs.createReadStream(file.full, { start: 0, end: file.end });
    stream.on('error', () => (res.headersSent ? res.destroy() : res.status(404).end()));
    stream.pipe(res);
  }));
  return r;
}

/** Public routes guarded by HMAC signatures instead of a session. */
export function signedRoutes() {
  const r = Router();
  const sendSafely = (res, full, meta) => {
    // Never let the browser render downloaded files inline as HTML (stored XSS on our origin).
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.set('X-Content-Type-Options', 'nosniff');
    const inline = /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain|audio\/|video\/)/.test(meta.mimeType);
    res.type(inline ? meta.mimeType : 'application/octet-stream');
    res.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.name)}`);
    res.sendFile(full, (err) => err && !res.headersSent && res.status(404).end());
  };

  r.get('/files/:fileId/download/:userId', validate({
    params: z.object({ fileId: z.string().regex(/^file_[A-Za-z0-9_-]+$/), userId: z.string().regex(/^[a-f0-9]{24}$/) }),
    query: z.object({ exp: z.string().max(20), sig: z.string().max(100) }),
  }), asyncHandler(async (req, res) => {
    const { full, meta } = await files.openSignedDownload(req.params.fileId, req.params.userId, req.query.exp, req.query.sig);
    sendSafely(res, full, meta);
  }));

  r.get('/workspace-files/:userId/:encoded', validate({
    params: z.object({ userId: z.string().regex(/^[a-f0-9]{24}$/), encoded: z.string().regex(/^[A-Za-z0-9_-]{1,800}$/) }),
    query: z.object({ exp: z.string().max(20), sig: z.string().max(100) }),
  }), asyncHandler(async (req, res) => {
    const { full, meta } = await workspace.openWorkspaceDownload(req.params.userId, req.params.encoded, req.query.exp, req.query.sig);
    sendSafely(res, full, meta);
  }));

  r.get('/media/avatars/:userId/:key', validate({
    params: z.object({ userId: z.string().regex(/^[a-f0-9]{24}$/), key: z.string().max(80) }),
    query: z.object({ exp: z.string().max(20), sig: z.string().max(100) }),
  }), asyncHandler(async (req, res) => {
    const full = files.avatarFile(req.params.userId, req.params.key, req.query.exp, req.query.sig);
    sendSafely(res, full, { mimeType: `image/${req.params.key.split('.').pop()}`, name: req.params.key });
  }));
  return r;
}
