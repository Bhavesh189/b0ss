/**
 * /voices, /tts, /calls.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { limits } from '../middleware/rateLimit.js';
import { LIMITS } from '../config/limits.js';
import { listVoices, synthesize, createCall, endCall } from '../services/voice.js';

export function voiceRoutes() {
  const r = Router();

  r.get('/voices', asyncHandler(async (_req, res) => {
    res.json(await listVoices());
  }));

  r.post('/tts', limits.tts(), validate({
    body: z.object({ voiceId: z.string().min(1).max(200), text: z.string().min(1).max(LIMITS.ttsChars) }).strict(),
  }), asyncHandler(async (req, res) => {
    const { buffer, mimeType } = await synthesize(req.body);
    res.type(mimeType).send(buffer);
  }));

  r.post('/calls', validate({
    body: z.object({ voiceId: z.string().max(200).nullable().optional(), chatId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).nullable().optional() }).strict(),
  }), asyncHandler(async (req, res) => {
    res.status(201).json(await createCall(req.userId, req.body));
  }));

  r.post('/calls/:callId/end', validate({
    params: z.object({ callId: z.string().regex(/^call_[A-Za-z0-9_-]+$/) }),
    body: z.object({}).strict(),
  }), asyncHandler(async (req, res) => {
    await endCall(req.userId, req.params.callId);
    res.status(204).end();
  }));

  return r;
}
