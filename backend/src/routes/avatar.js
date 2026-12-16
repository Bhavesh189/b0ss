/**
 * /avatar — the per-user B0SS avatar (Cycle 22). Owner-only by
 * construction: every handler resolves inside the session user's own
 * storage, so another user's option id is simply a 404. The name in
 * every response is B0SS; there is no rename route, on purpose.
 *
 * Guests may use these (cosmetic, like voice/theme); generation still
 * obeys the token budget gate inside the service.
 */
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { asyncHandler, errors } from '../lib/errors.js';
import { LIMITS } from '../config/limits.js';
import { validate } from '../middleware/validate.js';
import { limits } from '../middleware/rateLimit.js';
import {
  getAvatarState, createAvatarOptionsFromUpload, createAvatarOptionsFromDescription,
  regenerateAvatarOptions, pickAvatarOption, resetAvatar, openAvatarImage,
} from '../services/avatarChange.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: LIMITS.avatarBytes, files: 1 } });

function sendImage(req, res, image) {
  if (!image) throw errors.notFound('Avatar image');
  res.set('ETag', image.etag);
  // Owner-only bytes: private caching keyed by content hash (the URL
  // carries ?v=<hash> for the active avatar), never shared caches.
  res.set('Cache-Control', 'private, max-age=86400, immutable');
  res.set('Content-Security-Policy', "default-src 'none'; sandbox");
  res.set('X-Content-Type-Options', 'nosniff');
  if (req.get('if-none-match') === image.etag) return res.status(304).end();
  res.type(image.mime);
  res.set('Content-Length', String(image.buffer.length));
  return res.send(image.buffer);
}

export function avatarRoutes() {
  const r = Router();

  r.get('/avatar', asyncHandler(async (req, res) => {
    res.json(await getAvatarState(req.userId));
  }));

  // One path, two shapes: multipart upload (file field "image") or a
  // JSON description / regenerate. The service decides honestly
  // whether generation is even configured.
  r.post('/avatar/options', limits.uploads(), upload.single('image'), asyncHandler(async (req, res) => {
    if (req.file) {
      const description = typeof req.body?.description === 'string' ? req.body.description : null;
      const result = await createAvatarOptionsFromUpload(req.userId, req.file.buffer, { description });
      return res.status(201).json(result);
    }
    const body = z.object({
      description: z.string().trim().min(2).max(500).optional(),
      regenerate: z.boolean().optional(),
    }).strict().parse(req.body ?? {});
    if (body.regenerate) return res.status(201).json(await regenerateAvatarOptions(req.userId));
    if (!body.description) throw errors.validation('Send an image file or a description', { field: 'description' });
    return res.status(201).json(await createAvatarOptionsFromDescription(req.userId, body.description));
  }));

  r.post('/avatar/pick', limits.messages(), validate({
    body: z.object({ optionId: z.string().regex(/^avopt_[A-Za-z0-9_-]+$/) }).strict(),
  }), asyncHandler(async (req, res) => {
    res.json(await pickAvatarOption(req.userId, req.body.optionId));
  }));

  r.post('/avatar/reset', limits.messages(), asyncHandler(async (req, res) => {
    res.json(await resetAvatar(req.userId));
  }));

  r.get('/avatar/image', asyncHandler(async (req, res) => {
    sendImage(req, res, await openAvatarImage(req.userId));
  }));

  r.get('/avatar/options/:optionId/image', validate({
    params: z.object({ optionId: z.string().regex(/^avopt_[A-Za-z0-9_-]+$/) }),
  }), asyncHandler(async (req, res) => {
    sendImage(req, res, await openAvatarImage(req.userId, req.params.optionId));
  }));

  return r;
}
