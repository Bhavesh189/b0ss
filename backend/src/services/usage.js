/**
 * Usage numbers for Settings → General → Usage.
 * Counts come from storage and the job table; nothing here is estimated.
 */
import { Job } from '../db/models/ops.js';
import { config } from '../config/env.js';
import { userData } from '../storage/userData.js';
import { usedBytes as quotaUsedBytes } from '../storage/workspace.js';
import { WalletTransaction } from '../db/models/ops.js';
import { getTokenUsage } from './metering.js';

export async function getUsage(user) {
  const userId = String(user._id);
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999));

  const chats = await userData(userId).chats.all();
  const huntsThisMonth = chats.filter((c) => c.createdAt >= start.toISOString()).length;

  // Messages this period are counted from job usage (one per turn) to avoid reading every hunt.
  const turns = await Job.countDocuments({ userId: user._id, kind: 'turn', createdAt: { $gte: start } });

  const spent = await WalletTransaction.aggregate([
    { $match: { userId: user._id, type: 'usage', status: 'succeeded', createdAt: { $gte: start } } },
    { $group: { _id: null, total: { $sum: '$credits' } } },
  ]);

  // Explicit usage screen: force a fresh walk (also refreshes the
  // quota cache that hot write paths use without walking).
  const usedBytes = await quotaUsedBytes(userId, { force: true });
  // Real AI token usage (metered per call from the provider's own counts).
  const tokens = await getTokenUsage(userId);
  const titles = new Map(chats.map((c) => [c.id, c.title]));
  tokens.hunts = tokens.hunts.map((h) => ({ ...h, title: titles.get(h.chatId) ?? 'Deleted hunt' }));
  return {
    period: { start: start.toISOString(), end: end.toISOString() },
    hunts: { used: huntsThisMonth, limit: null },
    messages: { used: turns, limit: null },
    credits: { used: Math.abs(spent[0]?.total ?? 0), balance: Math.max(0, user.credits ?? 0) },
    tokens,
    storage: { usedBytes, limitBytes: config.USER_QUOTA_BYTES },
  };
}
