/**
 * MongoDB connection and shared schema helpers.
 *
 * Mongo holds account-level data only: users, sessions, settings, permissions,
 * encrypted credentials (Armory, vault, connectors), wallet, support tickets and
 * the job queue. Hunts, messages, memory and files live in per-user storage.
 */
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';

mongoose.set('strictQuery', true);
// NOTE: do NOT enable `sanitizeFilter` globally. It wraps every `$`-operator
// in `$eq`, which breaks legitimate queries ($gt/$lt/$or on dates and leases).
// It is not needed here: every filter in this codebase is built server-side
// from zod-validated values — user input is never used as a query key.

export async function connectMongo(uri = config.MONGODB_URI) {
  if (!uri) throw new Error('MONGODB_URI is not set');
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000, maxPoolSize: 20 });
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
  logger.info('MongoDB connected');
}

export async function disconnectMongo() {
  await mongoose.disconnect();
}

/** toJSON transform: expose `id`, hide `_id`, `__v` and anything listed as private. */
export function publicJson(hidden = []) {
  return {
    virtuals: true,
    versionKey: false,
    transform(_doc, ret) {
      ret.id = String(ret._id);
      delete ret._id;
      for (const key of hidden) delete ret[key];
      return ret;
    },
  };
}

export const { Schema, Types } = mongoose;
export { mongoose };
