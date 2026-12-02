/**
 * Settings, permissions, suggestions, goals, feed, spaces and support.
 * (Small CRUD surfaces grouped in one router to keep the routes folder readable.)
 */
import { recordActivity } from '../services/activity.js';
import { Router } from 'express';
import { publishUserEvent, streamUserEvents } from '../services/userEvents.js';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { LIMITS } from '../config/limits.js';
import { validate } from '../middleware/validate.js';
import * as settings from '../services/settings.js';
import * as content from '../services/content.js';
import { Feedback, Issue } from '../db/models/ops.js';

const idParam = (key) => z.object({ [key]: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) });
const pageQuery = z.object({ cursor: z.string().max(500).optional(), limit: z.string().max(4).optional() });

// Bug bounty starters for the empty New Hunt screen. Static product copy, not user data.
const SUGGESTIONS = [
  'Run recon on a target',
  'Check what is in scope for a program',
  'Review my latest reports',
  'Draft a report from my notes',
];

export function accountRoutes() {
  const r = Router();

  // ---- live sync across devices (see services/userEvents.js) ----
  // SSE. ?after=<seq> resumes; no `after` starts from now. Heartbeat every 20 s.
  r.get('/events/stream', validate({ query: z.object({ after: z.string().regex(/^\d{1,15}$/).optional() }) }), asyncHandler(async (req, res) => {
    const after = req.query.after === undefined ? null : Number(req.query.after);
    await streamUserEvents(req.userId, after, res);
  }));

  // ---- settings & permissions ----
  r.get('/settings', asyncHandler(async (req, res) => res.json(await settings.getSettings(req.userId))));
  r.patch('/settings', validate({ body: settings.settingsPatchSchema }), asyncHandler(async (req, res) => {
    const updated = await settings.patchSettings(req.userId, req.body);
    // Theme, language, voice… follow the account to the user's other devices.
    await publishUserEvent(req.userId, 'settings_changed', { settings: updated });
    // Admin log: which settings changed (key names only, not their values).
    await recordActivity(req.userId, 'settings_changed', { meta: { keys: Object.keys(req.body ?? {}) } });
    res.json(updated);
  }));

  r.get('/permissions', asyncHandler(async (req, res) => res.json(await settings.getPermissions(req.userId))));
  r.patch('/permissions', validate({ body: settings.permissionsPatchSchema }), asyncHandler(async (req, res) => {
    res.json(await settings.patchPermissions(req.userId, req.body));
  }));
  r.delete('/permissions/grants/:id', validate({ params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) }) }), asyncHandler(async (req, res) => {
    await settings.revokeGrant(req.userId, req.params.id);
    res.status(204).end();
  }));

  r.get('/suggestions', (_req, res) => res.json({ items: SUGGESTIONS }));

  // ---- goals ----
  // The user can add, edit, pause/resume (status) and delete goals. The agent
  // creates its own through tools; `createdBy` is never taken from the body.
  const goalBody = z.object({
    title: z.string().trim().min(1).max(LIMITS.titleChars),
    nextStep: z.string().max(500).optional(),
    reason: z.string().max(1000).optional(),
    target: z.string().max(300).optional(),
    dueDate: z.string().datetime({ offset: true }).nullable().optional(),
    runAt: z.string().datetime({ offset: true }).nullable().optional(),
  });
  r.get('/goals', validate({ query: z.object({ status: z.enum(['open', 'in_progress', 'paused', 'done']).optional() }) }), asyncHandler(async (req, res) => res.json(await content.listGoals(req.userId, req.query))));
  r.post('/goals', validate({ body: goalBody.strict() }), asyncHandler(async (req, res) => {
    res.status(201).json(await content.createGoal(req.userId, req.body, { createdBy: { kind: 'user', label: 'You' } }));
  }));
  r.patch('/goals/:goalId', validate({
    params: idParam('goalId'),
    body: goalBody.extend({ status: z.enum(['open', 'in_progress', 'paused', 'done', 'on-track', 'needs-attention']), progress: z.number().int().min(0).max(100) }).partial().strict(),
  }), asyncHandler(async (req, res) => res.json(await content.updateGoal(req.userId, req.params.goalId, req.body))));
  r.delete('/goals/:goalId', validate({ params: idParam('goalId') }), asyncHandler(async (req, res) => {
    await content.deleteGoal(req.userId, req.params.goalId);
    res.status(204).end();
  }));

  // ---- feed & spaces ----
  r.get('/spaces', asyncHandler(async (req, res) => res.json(await content.listSpaces(req.userId))));
  r.post('/spaces', validate({ body: z.object({ name: z.string().trim().min(1).max(80), description: z.string().max(500).optional() }).strict() }), asyncHandler(async (req, res) => {
    res.status(201).json(await content.createSpace(req.userId, req.body));
  }));

  // ---- support ----
  r.post('/support/feedback', validate({ body: z.object({ message: z.string().trim().min(1).max(5000), rating: z.number().int().min(1).max(5).optional() }).strict() }), asyncHandler(async (req, res) => {
    const doc = await Feedback.create({ userId: req.userId, ...req.body });
    res.status(201).json({ id: String(doc._id) });
  }));
  r.post('/support/issues', validate({
    body: z.object({
      title: z.string().trim().min(1).max(200),
      description: z.string().trim().min(1).max(10000),
      includeDiagnostics: z.boolean(),
      diagnostics: z.object({ userAgent: z.string().max(500), url: z.string().max(2000), appVersion: z.string().max(50) }).partial().optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    const { title, description, includeDiagnostics, diagnostics } = req.body;
    const doc = await Issue.create({ userId: req.userId, title, description, diagnostics: includeDiagnostics ? diagnostics ?? null : null });
    res.status(201).json({ id: String(doc._id) });
  }));

  return r;
}
