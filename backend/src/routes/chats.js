/**
 * /chats — Hunts in the UI, chats in the API — plus messages and the SSE stream.
 *
 * Sending a message starts a server-side job and streams its events. Aborting
 * the stream only detaches; POST /chats/:id/cancel stops the work.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { LIMITS } from '../config/limits.js';
import { validate } from '../middleware/validate.js';
import { limits } from '../middleware/rateLimit.js';
import * as chats from '../services/chats.js';
import { startTurn, cancelHunt, streamHuntEvents } from '../services/agent.js';
import { deviceHashFromReq } from '../services/messageGate.js';
import { chatRunning, chatBusy, listJobs } from '../services/jobs.js';
import { lastSeq } from '../storage/eventLog.js';
import { huntSteps } from '../services/huntSteps.js';
import { chatSpend } from '../services/metering.js';
import { resolveScope } from '../services/scope.js';
import { getSupervisorStatus, pauseHunt, resumeHunt, stopHunt, updateHuntOptions } from '../services/huntControl.js';
import { huntLogForViewer, readHuntLog } from '../services/huntLog.js';
import { parseBoundedLimit } from '../lib/pagination.js';

const idParam = z.object({ chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) });
const pageQuery = z.object({ cursor: z.string().max(500).optional(), limit: z.string().max(4).optional() });

async function withStatus(userId, chat) {
  // `running` = a reply is being worked on (the client follows it live);
  // `waitingForUser` = the hunt is paused on a card in the chat.
  const [busy, active, seq] = await Promise.all([chatBusy(userId, chat.id), chatRunning(userId, chat.id), lastSeq(userId, chat.id)]);
  return { ...chat, status: busy ? 'running' : active ? 'waiting' : 'idle', running: busy, waitingForUser: active && !busy, lastSeq: seq };
}

export function chatRoutes() {
  const r = Router();

  r.get('/chats', validate({ query: pageQuery }), asyncHandler(async (req, res) => {
    const page = await chats.listChats(req.userId, req.query);
    res.json({ items: await Promise.all(page.items.map((c) => withStatus(req.userId, c))), nextCursor: page.nextCursor });
  }));

  r.post('/chats', validate({ body: z.object({ title: z.string().trim().max(LIMITS.titleChars).optional() }).strict() }), asyncHandler(async (req, res) => {
    res.status(201).json(await withStatus(req.userId, await chats.createChat(req.userId, req.body)));
  }));

  r.get('/chats/:chatId', validate({ params: idParam }), asyncHandler(async (req, res) => {
    res.json(await withStatus(req.userId, await chats.getChatRecord(req.userId, req.params.chatId).then((c) => chats.toChat(c))));
  }));

  // What this hunt has spent so far (latest hunt + all-time for the chat),
  // from the provider's own usage events. The user sees it in the chat header.
  r.get('/chats/:chatId/spend', validate({ params: idParam }), asyncHandler(async (req, res) => {
    await chats.getChatRecord(req.userId, req.params.chatId);
    res.json(await chatSpend(req.userId, req.params.chatId));
  }));

  // What this hunt may test: the hunt's program + linked programs + owned
  // assets, and what is out of scope. The ownership check is the same one
  // the steps route uses — another user's hunt is a 404, never their scope.
  r.get('/chats/:chatId/scope', validate({ params: idParam }), asyncHandler(async (req, res) => {
    await chats.getChatRecord(req.userId, req.params.chatId);
    res.json(await resolveScope(req.userId, { chatId: req.params.chatId }));
  }));

  r.patch('/chats/:chatId', validate({ params: idParam, body: z.object({ title: z.string().trim().min(1).max(LIMITS.titleChars) }).strict() }), asyncHandler(async (req, res) => {
    res.json(await withStatus(req.userId, await chats.renameChat(req.userId, req.params.chatId, req.body.title)));
  }));

  r.delete('/chats/:chatId', validate({ params: idParam }), asyncHandler(async (req, res) => {
    await cancelHunt(req.userId, req.params.chatId).catch(() => {});
    await chats.deleteChat(req.userId, req.params.chatId);
    res.status(204).end();
  }));

  r.get('/chats/:chatId/messages', validate({ params: idParam, query: pageQuery }), asyncHandler(async (req, res) => {
    res.json(await chats.listMessages(req.userId, req.params.chatId, req.query));
  }));

  // Send a message: validate first (JSON errors before the stream starts),
  // then stream the hunt's events live.
  r.post('/chats/:chatId/messages', limits.messages(), validate({
    params: idParam,
    body: z.object({
      content: z.string().trim().min(1).max(LIMITS.messageChars),
      attachmentIds: z.array(z.string().regex(/^file_[A-Za-z0-9_-]+$/)).max(LIMITS.attachmentsPerMessage).optional(),
      editOf: z.string().regex(/^msg_[A-Za-z0-9_-]+$/).optional(),
      replyToId: z.string().regex(/^msg_[A-Za-z0-9_-]+$/).optional(),
      // Non-stop hunt: keep hunting in phases until Stop, the balance runs
      // out, or the scope is exhausted (never for the one free message).
      // Tri-state: omitted = untouched toggle (server may default ON for
      // a hunt command); explicit false = user off, always wins.
      nonStop: z.boolean().optional(),
      huntOptions: z.object({
        budgetCapTokens: z.number().int().min(1500).max(10_000_000).nullable().optional(),
        workerCap: z.number().int().min(1).max(3).nullable().optional(),
      }).strict().optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    // Stream only this turn's events (replay from just before the new user message).
    const before = await lastSeq(req.userId, req.params.chatId);
    const { job } = await startTurn(req.userId, req.params.chatId, req.body, { deviceHash: deviceHashFromReq(req) });
    streamHuntEvents(req.userId, req.params.chatId, before, res, job?._id ?? null);
  }));

  // A message typed while B0SS is still replying (the open stream keeps showing
  // the reply). Folded into the running turn; answers JSON, not a stream.
  r.post('/chats/:chatId/inputs', limits.messages(), validate({
    params: idParam,
    body: z.object({
      content: z.string().trim().min(1).max(LIMITS.messageChars),
      attachmentIds: z.array(z.string().regex(/^file_[A-Za-z0-9_-]+$/)).max(LIMITS.attachmentsPerMessage).optional(),
      replyToId: z.string().regex(/^msg_[A-Za-z0-9_-]+$/).optional(),
      nonStop: z.boolean().optional(),
      huntOptions: z.object({
        budgetCapTokens: z.number().int().min(1500).max(10_000_000).nullable().optional(),
        workerCap: z.number().int().min(1).max(3).nullable().optional(),
      }).strict().optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    const { userMessage, folded } = await startTurn(req.userId, req.params.chatId, req.body, { deviceHash: deviceHashFromReq(req) });
    res.status(202).json({ message: userMessage, folded: Boolean(folded) });
  }));

  r.post('/chats/:chatId/messages/:messageId/regenerate', limits.messages(), validate({
    params: z.object({ chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), messageId: z.string().regex(/^msg_[A-Za-z0-9_-]+$/) }),
    body: z.object({}).strict(),
  }), asyncHandler(async (req, res) => {
    const before = await lastSeq(req.userId, req.params.chatId);
    const { job } = await startTurn(req.userId, req.params.chatId, { content: '', regenerateOf: req.params.messageId }, { deviceHash: deviceHashFromReq(req) });
    streamHuntEvents(req.userId, req.params.chatId, before, res, job?._id ?? null);
  }));

  // Delete one of your own messages (not while the hunt is replying).
  r.delete('/chats/:chatId/messages/:messageId', validate({
    params: z.object({ chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), messageId: z.string().regex(/^msg_[A-Za-z0-9_-]+$/) }),
  }), asyncHandler(async (req, res) => {
    if (await chatBusy(req.userId, req.params.chatId)) throw errors.conflict('Wait until the reply finishes', 'already_running');
    await chats.deleteUserMessage(req.userId, req.params.chatId, req.params.messageId);
    res.status(204).end();
  }));

  r.put('/chats/:chatId/messages/:messageId/feedback', validate({
    params: z.object({ chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), messageId: z.string().regex(/^msg_[A-Za-z0-9_-]+$/) }),
    body: z.object({ value: z.enum(['up', 'down']).nullable() }).strict(),
  }), asyncHandler(async (req, res) => {
    await chats.setFeedback(req.userId, req.params.chatId, req.params.messageId, req.body.value);
    res.json({ ok: true });
  }));

  // Emoji reaction on a B0SS reply (one per side; null clears). The other
  // devices get a `message_reaction` live-sync event.
  r.put('/chats/:chatId/messages/:messageId/reaction', validate({
    params: z.object({ chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), messageId: z.string().regex(/^msg_[A-Za-z0-9_-]+$/) }),
    body: z.object({ emoji: z.enum(chats.REACTION_EMOJI).nullable() }).strict(),
  }), asyncHandler(async (req, res) => {
    const reactions = await chats.setUserReaction(req.userId, req.params.chatId, req.params.messageId, req.body.emoji);
    res.json({ ok: true, reactions });
  }));

  // Resume: replay events after `after`, then follow live.
  r.get('/chats/:chatId/events', validate({ params: idParam, query: z.object({ after: z.string().regex(/^\d{1,15}$/).optional() }) }), asyncHandler(async (req, res) => {
    await chats.getChatRecord(req.userId, req.params.chatId);
    streamHuntEvents(req.userId, req.params.chatId, Number(req.query.after ?? 0), res);
  }));

  r.post('/chats/:chatId/cancel', validate({ params: idParam, body: z.object({}).strict() }), asyncHandler(async (req, res) => {
    await cancelHunt(req.userId, req.params.chatId);
    res.status(204).end();
  }));

  // Cycle 12 supervisor/plan status + hunt controls (owner only; another
  // user's hunt is a 404 from getChatRecord inside the service).
  r.get('/chats/:chatId/supervisor', validate({ params: idParam }), asyncHandler(async (req, res) => {
    res.json(await getSupervisorStatus(req.userId, req.params.chatId));
  }));
  // Owner view of the hunt log: kinds/ids/codes/counts only, no free text.
  r.get('/chats/:chatId/hunt-log', validate({
    params: idParam,
    query: z.object({ limit: z.string().max(4).optional() }),
  }), asyncHandler(async (req, res) => {
    await chats.getChatRecord(req.userId, req.params.chatId);
    const limit = parseBoundedLimit(req.query.limit, { fallback: 1000, max: 9999 });
    const entries = await readHuntLog(req.userId, req.params.chatId, { limit });
    res.json({ entries: huntLogForViewer(entries, 'user') });
  }));
  r.post('/chats/:chatId/pause', validate({ params: idParam, body: z.object({}).strict() }), asyncHandler(async (req, res) => {
    res.json(await pauseHunt(req.userId, req.params.chatId));
  }));
  r.post('/chats/:chatId/resume', validate({ params: idParam, body: z.object({}).strict() }), asyncHandler(async (req, res) => {
    res.json(await resumeHunt(req.userId, req.params.chatId));
  }));
  r.post('/chats/:chatId/stop', validate({ params: idParam, body: z.object({}).strict() }), asyncHandler(async (req, res) => {
    res.json(await stopHunt(req.userId, req.params.chatId));
  }));
  r.patch('/chats/:chatId/hunt-options', validate({
    params: idParam,
    body: z.object({
      budgetCapTokens: z.number().int().min(1500).max(10_000_000).nullable().optional(),
      workerCap: z.number().int().min(1).max(3).nullable().optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await updateHuntOptions(req.userId, req.params.chatId, req.body));
  }));

  // The avatar panel's step cards, rebuilt from the hunt's own event log (oldest first).
  r.get('/chats/:chatId/steps', validate({ params: idParam }), asyncHandler(async (req, res) => {
    await chats.getChatRecord(req.userId, req.params.chatId);
    const [steps, running] = await Promise.all([huntSteps(req.userId, req.params.chatId), chatRunning(req.userId, req.params.chatId)]);
    // The log says "still going" but no job is: the run died with the server. Show it as stopped.
    if (steps.running && !running) {
      const last = steps.items.at(-1);
      if (last?.status === 'active') last.status = 'stopped';
    }
    res.json({ items: steps.items, running });
  }));

  // Jobs for one hunt (chips above the composer come from `tool` events; this is the list view).
  r.get('/chats/:chatId/jobs', validate({ params: idParam }), asyncHandler(async (req, res) => {
    await chats.getChatRecord(req.userId, req.params.chatId);
    res.json(await listJobs(req.userId, { chatId: req.params.chatId }));
  }));

  return r;
}
