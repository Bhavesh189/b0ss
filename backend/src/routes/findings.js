/**
 * /findings — the War Room findings list, plus a CVSS v3.1 calculator.
 *   GET /findings        (the user's finding nodes, newest first)
 *   GET /findings/cvss   (score a vector: ?vector=CVSS:3.1/...)
 * Findings are per-user only: they are read from the caller's own graph
 * nodes, never from another user's data.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { parseLimit, parseBoundedLimit, pageArray, newestFirst, cursorDateKey } from '../lib/pagination.js';
import { userData } from '../storage/userData.js';
import { baseScore } from '../lib/cvss.js';
import { toNode, SEVERITIES } from '../services/warroom.js';
import { listFindings, countFindings, findingsStorageStatus } from '../services/verification.js';
import { loadGraph, graphStorageStatus } from '../services/huntGraph.js';
import { authzSummary, publicAuthzView } from '../services/authzMatrix.js';
import { logicSummary, publicLogicView } from '../services/huntLogic.js';
import { mediaStorageStatus } from '../services/huntMedia.js';

const segment = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);

export function findingsRoutes() {
  const r = Router();

  r.get('/findings', validate({
    query: z.object({
      severity: z.enum(SEVERITIES).optional(),
      target: z.string().max(200).optional(),
      chatId: segment.optional(),
      limit: z.string().max(4).optional(),
      cursor: z.string().max(500).optional(),
    }),
  }), asyncHandler(async (req, res) => {
    const { severity, target, chatId, cursor, limit } = req.query;
    let items = (await userData(req.userId).graphNodes.all()).filter((n) => n.type === 'finding');
    if (severity) items = items.filter((n) => (n.severity ?? 'info') === severity);
    if (target) items = items.filter((n) => n.target === target);
    if (chatId) items = items.filter((n) => n.chatId === chatId);
    const key = (n) => cursorDateKey(n.createdAt, n.id); // junk date pages last, never pins
    items.sort((a, b) => newestFirst(key(a), key(b)));
    const page = pageArray(items, {
      cursor,
      limit: parseLimit(limit),
      keyOf: key,
      compare: newestFirst,
    });
    // Canonical counts: War Room nodes split by confirmed/suspected, plus —
    // for one hunt — the evidence-store counts that the hunt summary uses,
    // including verificationClasses {evidenceVerified, evidenceCandidate,
    // legacyVerified, suspected} unique counts (only evidenceVerified is
    // blind-passed/confirmed; candidate = proof + retest, blind not passed;
    // legacy = self-attested, no captured proof).
    // The cross-hunt War Room list has no single canonical record set, so
    // the class split is exposed per hunt rather than undercounted here.
    // Corrupt hunt storage is user-visible, never zero-counted: a
    // quarantined graph/findings file surfaces in summary.storage with
    // its preserved-copy name and recovery action (Cycle 17).
    const storage = chatId ? {
      graph: await graphStorageStatus(req.userId, chatId).catch(() => null),
      findings: await findingsStorageStatus(req.userId, chatId).catch(() => null),
    } : null;
    const canonical = chatId
      ? await listFindings(req.userId, chatId).then(countFindings).catch((err) => (
        err?.code === 'storage_corrupt' ? null : countFindings([])
      ))
      : null;
    const summary = {
      warRoomFindings: items.length,
      confirmed: items.filter((n) => n.status === 'confirmed').length,
      suspected: items.filter((n) => n.status !== 'confirmed').length,
      ...(chatId ? { canonical, storage } : {}),
      // Cycle 5: authz matrix counts for this hunt (leak/suspected are
      // unverified signals, never finding counts).
      // Cycle 20 elite report media storage for this hunt.
      ...(chatId ? { media: await mediaStorageStatus(req.userId, chatId).catch(() => null) } : {}),
      ...(chatId ? { authz: await loadGraph(req.userId, chatId).then((g) => {
        const { next, actors, ...counts } = authzSummary(g);
        return { ...counts, next };
      }).catch(() => null) } : {}),
      // Cycle 23: business-logic counts for this hunt (violated cases
      // are candidates, never finding counts, until blind passes).
      ...(chatId ? { businessLogic: await loadGraph(req.userId, chatId)
        .then((g) => logicSummary(g)).catch(() => null) } : {}),
    };
    res.json({ items: page.items.map(toNode), nextCursor: page.nextCursor, summary });
  }));

  // GET /authz-matrix?chatId=… — capped redacted matrix rows for one hunt.
  // Per-user: reads only the caller's own hunt graph. No vaultRef, raw
  // object id, headers or marker ever leave through here.
  r.get('/authz-matrix', validate({
    query: z.object({
      chatId: segment,
      limit: z.string().max(4).optional(),
    }),
  }), asyncHandler(async (req, res) => {
    const graph = await loadGraph(req.userId, req.query.chatId);
    const limit = parseBoundedLimit(req.query.limit, { fallback: 100, max: 250 });
    res.json({ chatId: req.query.chatId, ...publicAuthzView(graph, { limit }) });
  }));

  // GET /business-logic?chatId=… — capped redacted workflow/case rows.
  // Per-user: reads only the caller's own hunt graph. No body templates,
  // credentials or raw object ids ever leave through here; violated
  // cases are labelled unverified candidates.
  r.get('/business-logic', validate({
    query: z.object({
      chatId: segment,
      limit: z.string().max(4).optional(),
    }),
  }), asyncHandler(async (req, res) => {
    const graph = await loadGraph(req.userId, req.query.chatId);
    const limit = parseBoundedLimit(req.query.limit, { fallback: 40, max: 40 });
    res.json({ chatId: req.query.chatId, ...publicLogicView(graph, { limit }) });
  }));

  r.get('/findings/cvss', validate({
    query: z.object({ vector: z.string().min(1).max(200) }),
  }), asyncHandler(async (req, res) => {
    const result = baseScore(req.query.vector);
    res.json(result);
  }));

  return r;
}
