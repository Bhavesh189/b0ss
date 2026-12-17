/**
 * Cycle 25 proactive options + recovery routes (owner-only unless admin).
 *   GET  /chats/:chatId/actions            availableActions + recovery
 *   POST /chats/:chatId/actions/confirm-token
 *   POST /chats/:chatId/actions/retry-blocked | rerun-blind | rerecord-media
 *   POST /chats/:chatId/actions/dismiss-lead | reopen-lead
 *   POST /chats/:chatId/actions/retranslate | report-language-reset
 *   POST /chats/:chatId/actions/reoffer-connect | reopen-vault
 *   POST /chats/:chatId/actions/apply-scope-next
 *   GET  /chats/:chatId/actions/share-status
 *   GET  /chats/:chatId/leads              owner lead list (no secret values)
 *   GET  /chats/:chatId/findings?class=    canonical findings by class
 *   GET|POST /chats/:chatId/report-export  bundle manifest preview/write
 *   GET|PUT  /chats/:chatId/scope-next     next-hunt scope (never mid-hunt)
 *   GET  /chats/:chatId/recovery           quarantined artefacts + preview
 *   POST /chats/:chatId/recovery/:artefactId/restore|discard
 *   GET  /admin/recovery/:userId/:chatId   admin view of any hunt
 *   POST /admin/recovery/:userId/:chatId/:artefactId/restore|discard
 *   POST /admin/recovery/:userId/:chatId/confirm-token
 * Mutations are rate-limited and audit-logged in the service.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { limits } from '../middleware/rateLimit.js';
import { isAdminUser } from '../lib/controlToken.js';
import { loadGraph } from '../services/huntGraph.js';
import { chatBusy } from '../services/jobs.js';
import {
  availableActionsFor, issueConfirmToken, listRecovery, recoverArtefact,
  retryBlocked, rerunBlind, rerecordMedia, listHuntLeads, dismissLead,
  reopenLead, listHuntFindings, reportExport, retranslateStale,
  resetReportLanguage, reofferConnect, reopenVaultGate, getScopeNext,
  setScopeNext, applyScopeNext, shareStatus, OPTIONS_AUDIT,
} from '../services/huntActions.js';

const idParam = z.object({ chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) });
const artefactParam = idParam.extend({
  artefactId: z.string().regex(/^(graph|findings|evidence-index|ev_[A-Za-z0-9_-]+)$/),
});
const empty = z.object({}).strict();

export function huntActionRoutes() {
  const r = Router();
  const adminOnly = (req, _res, next) => (isAdminUser(req.user) ? next() : next(errors.forbidden('Admins only')));

  r.get('/chats/:chatId/actions', validate({ params: idParam }), asyncHandler(async (req, res) => {
    const { getChatRecord } = await import('../services/chats.js');
    await getChatRecord(req.userId, req.params.chatId);
    const graph = await loadGraph(req.userId, req.params.chatId).catch(() => null);
    const busyState = await chatBusy(req.userId, req.params.chatId)
      .then((v) => ({ running: v, runningUnknown: false }), () => ({ running: false, runningUnknown: true }));
    const { availableActions, recovery } = await availableActionsFor(req.userId, req.params.chatId, {
      graph, ...busyState,
      outcome: graph?.plan?.supervisor?.outcome ?? null,
    });
    res.json({ chatId: req.params.chatId, availableActions, recovery, audit: OPTIONS_AUDIT });
  }));

  r.post('/chats/:chatId/actions/confirm-token', limits.sensitive(), validate({
    params: idParam,
    body: z.object({
      action: z.enum(['recovery-discard']),
      targetId: z.string().max(120).nullable().optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await issueConfirmToken(req.userId, req.params.chatId, req.body));
  }));

  const post = (suffix, body, fn) => r.post(`/chats/:chatId/actions/${suffix}`,
    limits.messages(), validate({ params: idParam, body }),
    asyncHandler(async (req, res) => res.json(await fn(req.userId, req.params.chatId, req.body))));

  post('retry-blocked', z.object({
    host: z.string().max(253).optional(),
    cellKeys: z.array(z.string().max(400)).max(100).optional(),
  }).strict(), retryBlocked);
  post('rerun-blind', z.object({ findingId: z.string().min(1).max(200) }).strict(), rerunBlind);
  post('rerecord-media', z.object({ findingId: z.string().min(1).max(200) }).strict(), rerecordMedia);
  post('dismiss-lead', z.object({
    leadId: z.string().min(1).max(120), reason: z.string().min(10).max(300),
  }).strict(), dismissLead);
  post('reopen-lead', z.object({
    leadId: z.string().min(1).max(120), reason: z.string().min(10).max(300),
  }).strict(), reopenLead);
  post('retranslate', z.object({ language: z.string().max(40).optional() }).strict(), retranslateStale);
  post('report-language-reset', empty, (u, c) => resetReportLanguage(u, c));
  post('reoffer-connect', z.object({ platform: z.string().max(40) }).strict(), reofferConnect);
  post('reopen-vault', z.object({
    label: z.string().max(200).optional(),
    allowedHosts: z.array(z.string().max(253)).max(20).optional(),
    fields: z.array(z.string().max(50)).max(10).optional(),
  }).strict(), reopenVaultGate);
  post('apply-scope-next', empty, (u, c) => applyScopeNext(u, c));

  r.get('/chats/:chatId/actions/share-status', validate({ params: idParam }),
    asyncHandler(async (req, res) => res.json(await shareStatus(req.userId, req.params.chatId))));

  r.get('/chats/:chatId/leads', validate({ params: idParam }),
    asyncHandler(async (req, res) => res.json(await listHuntLeads(req.userId, req.params.chatId))));

  r.get('/chats/:chatId/findings', validate({
    params: idParam,
    query: z.object({
      class: z.string().max(40).optional(),
      severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
      bugClass: z.string().max(80).optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => res.json(await listHuntFindings(req.userId, req.params.chatId, {
    cls: req.query.class ?? null, severity: req.query.severity ?? null, bugClass: req.query.bugClass ?? null,
  }))));

  r.get('/chats/:chatId/report-export', validate({ params: idParam }),
    asyncHandler(async (req, res) => res.json(await reportExport(req.userId, req.params.chatId, { write: false }))));
  r.post('/chats/:chatId/report-export', limits.messages(), validate({ params: idParam, body: empty }),
    asyncHandler(async (req, res) => res.json(await reportExport(req.userId, req.params.chatId, { write: true }))));

  r.get('/chats/:chatId/scope-next', validate({ params: idParam }),
    asyncHandler(async (req, res) => res.json(await getScopeNext(req.userId, req.params.chatId))));
  r.put('/chats/:chatId/scope-next', limits.messages(), validate({
    params: idParam,
    body: z.object({
      kind: z.enum(['owned', 'armory', 'clear']),
      hosts: z.array(z.string().max(253)).max(20).optional(),
      includeSubdomains: z.boolean().optional(),
      programId: z.string().max(80).optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => res.json(await setScopeNext(req.userId, req.params.chatId, req.body))));

  // Recovery — owner surface.
  r.get('/chats/:chatId/recovery', validate({ params: idParam }), asyncHandler(async (req, res) => {
    const { getChatRecord } = await import('../services/chats.js');
    await getChatRecord(req.userId, req.params.chatId);
    res.json(await listRecovery(req.userId, req.params.chatId));
  }));
  for (const action of ['restore', 'discard']) {
    r.post(`/chats/:chatId/recovery/:artefactId/${action}`, limits.sensitive(), validate({
      params: artefactParam,
      body: z.object({ confirmToken: z.string().max(200).optional() }).strict(),
    }), asyncHandler(async (req, res) => {
      const { getChatRecord } = await import('../services/chats.js');
      await getChatRecord(req.userId, req.params.chatId);
      res.json(await recoverArtefact(req.userId, req.params.chatId, req.params.artefactId, {
        action, confirmToken: req.body.confirmToken ?? null, actor: 'owner',
      }));
    }));
  }

  // Recovery — admin surface (any hunt; audited as admin in that hunt's log).
  const adminParams = z.object({
    userId: z.string().regex(/^[a-f0-9]{24}$/),
    chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  });
  r.get('/admin/recovery/:userId/:chatId', adminOnly, validate({ params: adminParams }),
    asyncHandler(async (req, res) => res.json(await listRecovery(req.params.userId, req.params.chatId))));
  r.post('/admin/recovery/:userId/:chatId/confirm-token', adminOnly, limits.sensitive(), validate({
    params: adminParams,
    body: z.object({
      action: z.enum(['recovery-discard']),
      targetId: z.string().max(120).nullable().optional(),
    }).strict(),
  }), asyncHandler(async (req, res) => {
    // Token is bound to the ADMIN as actor + the target hunt.
    res.json(await issueConfirmToken(req.userId, req.params.chatId, { ...req.body, adminActor: true, targetUserId: req.params.userId }));
  }));
  for (const action of ['restore', 'discard']) {
    r.post(`/admin/recovery/:userId/:chatId/:artefactId/${action}`, adminOnly, limits.sensitive(), validate({
      params: adminParams.extend({
        artefactId: z.string().regex(/^(graph|findings|evidence-index|ev_[A-Za-z0-9_-]+)$/),
      }),
      body: z.object({ confirmToken: z.string().max(200).optional() }).strict(),
    }), asyncHandler(async (req, res) => {
      res.json(await recoverArtefact(req.params.userId, req.params.chatId, req.params.artefactId, {
        action, confirmToken: req.body.confirmToken ?? null,
        actor: 'admin', actorUserId: req.userId,
      }));
    }));
  }

  return r;
}
