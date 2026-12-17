/**
 * Feed (disclosed-bug showcase) and War Room routes.
 *   public:  GET /public/feed                (no session; what investors see)
 *   user:    GET /feed, PATCH /feed/:id      (opt a report out)
 *            POST /platform/submissions/:id/disclosure  (Bugcrowd public link)
 *            GET /warroom, GET /warroom/timeline/:chatId,
 *            PATCH /warroom/chains/:id, DELETE /warroom/nodes/:id
 *   admin:   GET /admin/feed, PATCH /admin/feed/:id (hide)
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { isAdminUser } from '../lib/controlToken.js';
import * as showcase from '../services/showcase.js';
import * as warroom from '../services/warroom.js';
import { getSupervisorStatus } from '../services/huntControl.js';

const oid = z.string().regex(/^[a-f0-9]{24}$/i);
const feedQuery = z.object({ limit: z.string().regex(/^\d{1,3}$/).optional(), before: z.string().regex(/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})(\|[a-f0-9]{24})?$/i).optional() });

export function publicFeedRoutes() {
  const r = Router();
  r.get('/public/feed', validate({ query: feedQuery }), asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(await showcase.listPublicFeed(req.query));
  }));
  return r;
}

export function showcaseRoutes() {
  const r = Router();
  r.get('/feed', validate({ query: feedQuery }), asyncHandler(async (req, res) => res.json(await showcase.listFeedForUser(req.userId, req.query))));
  r.patch('/feed/:id', validate({ params: z.object({ id: oid }), body: z.object({ optedOut: z.boolean() }).strict() }), asyncHandler(async (req, res) => {
    res.json(await showcase.setOptOut(req.userId, req.params.id, req.body.optedOut));
  }));
  r.post('/platform/submissions/:id/disclosure', validate({ params: z.object({ id: oid }), body: z.object({ url: z.string().url().max(500) }).strict() }), asyncHandler(async (req, res) => {
    res.json(await showcase.verifyBugcrowdDisclosure(req.userId, req.params.id, req.body.url));
  }));

  const adminOnly = (req, _res, next) => (isAdminUser(req.user) ? next() : next(errors.forbidden('Admins only')));
  r.get('/admin/feed', adminOnly, asyncHandler(async (_req, res) => res.json(await showcase.adminListFeed())));
  r.patch('/admin/feed/:id', adminOnly, validate({ params: z.object({ id: oid }), body: z.object({ hidden: z.boolean() }).strict() }), asyncHandler(async (req, res) => {
    res.json(await showcase.adminSetHidden(req.params.id, req.body.hidden));
  }));

  // ---- War Room ----
  const segment = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
  r.get('/warroom', validate({ query: z.object({ target: z.string().max(200).optional() }) }), asyncHandler(async (req, res) => res.json(await warroom.getGraph(req.userId, req.query))));
  r.get('/warroom/timeline/:chatId', validate({ params: z.object({ chatId: segment }) }), asyncHandler(async (req, res) => {
    const { getChatRecord } = await import('../services/chats.js');
    await getChatRecord(req.userId, req.params.chatId); // 404 for someone else's hunt
    res.json({ items: await warroom.huntTimeline(req.userId, req.params.chatId) });
  }));
  // War Room plan panel: supervisor/queue/workers/verdicts/stall ladder/
  // budget pacing/completion checklist/spend-by-role for one hunt.
  r.get('/warroom/plan/:chatId', validate({ params: z.object({ chatId: segment }) }), asyncHandler(async (req, res) => {
    res.json(await getSupervisorStatus(req.userId, req.params.chatId));
  }));
  r.patch('/warroom/chains/:id', validate({ params: z.object({ id: segment }), body: z.object({ status: z.enum(['proposed', 'confirmed', 'rejected']) }).strict() }), asyncHandler(async (req, res) => {
    res.json(await warroom.setChainStatus(req.userId, req.params.id, req.body.status));
  }));
  r.delete('/warroom/nodes/:id', validate({ params: z.object({ id: segment }) }), asyncHandler(async (req, res) => {
    await warroom.deleteNode(req.userId, req.params.id);
    res.status(204).end();
  }));
  return r;
}
