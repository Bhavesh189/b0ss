/**
 * /approvals, /jobs, /schedules, /memories, /notifications, /vault.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { listApprovals, decideApproval, createVaultRequest, fulfilVaultRequest, listNotifications, markNotificationsRead } from '../services/agentCore.js';
import { listJobs, getJob, cancelJob, pauseJob } from '../services/jobs.js';
import { listMemories, updateMemory, deleteMemory } from '../services/memory.js';
import { userData } from '../storage/userData.js';
import { listSchedules, createCronSchedule, updateSchedule, deleteSchedule, createScheduledMessage, cancelSchedule } from '../services/scheduler.js';
import { id } from '../lib/crypto.js';

const idParam = (key) => z.object({ [key]: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) });
const pageQuery = z.object({ cursor: z.string().max(500).optional(), limit: z.string().max(4).optional() });

const scheduleBody = z.object({
  title: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(4000),
  cron: z.string().regex(/^(\S+\s+){4}\S+$/, 'must be a 5-field cron expression'),
  timezone: z.string().max(60).optional(),
});


export function agentRoutes() {
  const r = Router();

  // ---- approvals ----
  r.get('/approvals', validate({ query: z.object({ status: z.enum(['pending', 'approved', 'denied', 'superseded', 'all']).optional(), chatId: z.string().max(80).optional(), cursor: z.string().max(500).optional(), limit: z.string().max(4).optional() }) }), asyncHandler(async (req, res) => {
    res.json(await listApprovals(req.userId, req.query));
  }));
  r.post('/approvals/:id/approve', validate({ params: idParam('id'), body: z.object({}).strict() }), asyncHandler(async (req, res) => {
    res.json(await decideApproval(req.userId, req.params.id, 'approved'));
  }));
  r.post('/approvals/:id/deny', validate({ params: idParam('id'), body: z.object({ reason: z.string().max(1000).optional() }).strict() }), asyncHandler(async (req, res) => {
    res.json(await decideApproval(req.userId, req.params.id, 'denied', req.body.reason ?? null));
  }));

  // ---- secure vault (credential requests from the agent) ----
  r.get('/vault/requests', asyncHandler(async (req, res) => {
    const approvals = await userData(req.userId).approvals.find((a) => a.vaultId && a.status === 'pending');
    res.json({ items: approvals.map((a) => ({ id: a.vaultId, approvalId: a.id, label: a.title.replace(/^Secret needed: /, ''), chatId: a.chatId, status: 'pending' })) });
  }));
  r.post('/vault/requests/:id/fulfil', validate({ params: idParam('id'), body: z.object({ values: z.record(z.string(), z.string().min(1).max(2000)) }).strict() }), asyncHandler(async (req, res) => {
    res.json(await fulfilVaultRequest(req.userId, req.params.id, req.body.values));
  }));
  // Direct creation is also possible from a hunt (the agent normally creates these itself).
  r.post('/vault/requests', validate({ body: z.object({ chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), label: z.string().trim().min(1).max(200), allowedHosts: z.array(z.string().max(253)).max(20).optional(), fields: z.array(z.string().max(50)).max(10).optional() }).strict() }), asyncHandler(async (req, res) => {
    res.status(201).json(await createVaultRequest(req.userId, req.body));
  }));

  // ---- jobs ----
  r.get('/jobs', validate({ query: z.object({ chatId: z.string().max(80).optional(), status: z.string().max(20).optional(), cursor: z.string().max(500).optional(), limit: z.string().max(4).optional() }) }), asyncHandler(async (req, res) => {
    res.json(await listJobs(req.userId, req.query));
  }));
  r.get('/jobs/:id', validate({ params: idParam('id') }), asyncHandler(async (req, res) => {
    const job = await getJob(req.userId, req.params.id);
    res.json({ id: String(job._id), kind: job.kind, chatId: job.chatId, status: job.status, title: job.title, attempts: job.attempts, error: job.error ?? null, createdAt: job.createdAt?.toISOString(), finishedAt: job.finishedAt?.toISOString() ?? null });
  }));
  r.post('/jobs/:id/cancel', validate({ params: idParam('id'), body: z.object({}).strict() }), asyncHandler(async (req, res) => {
    await cancelJob(req.userId, req.params.id);
    res.status(204).end();
  }));
  r.post('/jobs/:id/pause', validate({ params: idParam('id'), body: z.object({}).strict() }), asyncHandler(async (req, res) => {
    await pauseJob(req.userId, req.params.id);
    res.status(204).end();
  }));

  // ---- schedules ----
  // Stored in Mongo and fired by the scheduler (services/scheduler.js).
  r.get('/schedules', asyncHandler(async (req, res) => {
    res.json({ items: await listSchedules(req.userId) });
  }));
  r.post('/schedules', validate({ body: scheduleBody.strict() }), asyncHandler(async (req, res) => {
    res.status(201).json(await createCronSchedule(req.userId, { ...req.body, timezone: req.body.timezone ?? 'Asia/Kolkata' }));
  }));
  r.patch('/schedules/:id', validate({ params: idParam('id'), body: scheduleBody.partial().extend({ status: z.enum(['active', 'paused']) }).partial().strict() }), asyncHandler(async (req, res) => {
    res.json(await updateSchedule(req.userId, req.params.id, req.body));
  }));
  r.delete('/schedules/:id', validate({ params: idParam('id') }), asyncHandler(async (req, res) => {
    if (!(await deleteSchedule(req.userId, req.params.id))) throw errors.notFound('Schedule');
    res.status(204).end();
  }));

  // ---- scheduled messages (sent to B0SS as the user at the chosen time) ----
  r.get('/scheduled-messages', asyncHandler(async (req, res) => {
    res.json({ items: await listSchedules(req.userId, { kind: 'message' }) });
  }));
  r.post('/scheduled-messages', validate({ body: z.object({
    content: z.string().trim().min(1).max(4000),
    at: z.string().max(40),
    chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).nullable().optional(),
    timezone: z.string().max(60).optional(),
  }).strict() }), asyncHandler(async (req, res) => {
    res.status(201).json(await createScheduledMessage(req.userId, req.body));
  }));
  r.delete('/scheduled-messages/:id', validate({ params: idParam('id') }), asyncHandler(async (req, res) => {
    if (!(await cancelSchedule(req.userId, req.params.id))) throw errors.notFound('Scheduled message');
    res.status(204).end();
  }));

  // ---- memories ----
  r.get('/memories', validate({ query: pageQuery.extend({ q: z.string().max(200).optional() }) }), asyncHandler(async (req, res) => {
    res.json(await listMemories(req.userId, req.query));
  }));
  r.patch('/memories/:id', validate({ params: idParam('id'), body: z.object({ content: z.string().trim().min(1).max(2000) }).strict() }), asyncHandler(async (req, res) => {
    res.json(await updateMemory(req.userId, req.params.id, req.body.content));
  }));
  r.delete('/memories/:id', validate({ params: idParam('id') }), asyncHandler(async (req, res) => {
    await deleteMemory(req.userId, req.params.id);
    res.status(204).end();
  }));

  // ---- notifications ----
  r.get('/notifications', validate({ query: pageQuery }), asyncHandler(async (req, res) => {
    res.json(await listNotifications(req.userId, req.query));
  }));
  r.post('/notifications/read', validate({ body: z.object({ ids: z.array(z.string()).max(100).optional(), all: z.boolean().optional() }).strict() }), asyncHandler(async (req, res) => {
    await markNotificationsRead(req.userId, req.body);
    res.status(204).end();
  }));

  return r;
}
