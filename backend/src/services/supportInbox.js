/**
 * Admin support inbox: Help & Support feedback and "Report an issue"
 * submissions in one newest-first list, with a simple status workflow
 * (open → read → resolved) for the Admin panel.
 *
 * Feedback, issues and access requests live in separate collections; the list merges them by
 * (createdAt, _id) so a cursor page is stable while new items arrive.
 */
import { mongoose } from '../db/mongo.js';
import { Feedback, Issue, AbuseRequest, SUPPORT_STATUSES } from '../db/models/ops.js';
import { User } from '../db/models/account.js';
import { errors } from '../lib/errors.js';
import { encodeCursor, decodeCursor, parseLimit } from '../lib/pagination.js';
import { safePictureUrl } from '../lib/pictureUrl.js';
import { publicAvatarUrl } from './files.js';

export const INBOX_TYPES = ['feedback', 'issue', 'abuse'];
const MODELS = Object.assign(Object.create(null), { feedback: Feedback, issue: Issue, abuse: AbuseRequest });
// Legacy tickets without a status count as open, including on the overview.
// A torn/unknown status reads as open too, so the open filter is "not read
// or resolved" — the list, counts and overview can never disagree.
const openFilter = () => ({ $nin: ['read', 'resolved'] });
const COMMON = 'userId status createdAt updatedAt';
const FIELDS = {
  feedback: COMMON + ' message rating',
  issue: COMMON + ' title description diagnostics',
  abuse: COMMON + ' reason accountsOnDevice',
};

/** Files a restore-access request for a blocked account (dedupe: one open per user). */
export async function createAbuseRequest(userId, { reason, deviceHash = null, accountsOnDevice = 1 } = {}) {
  const existing = await AbuseRequest.findOne({ userId, status: { $in: ['open', 'read'] } }).lean();
  if (existing) return existing;
  return AbuseRequest.create({ userId, reason, deviceHash, accountsOnDevice });
}

// Stored rows can be torn/legacy; coerce at the source with the schema
// caps so clients never receive objects, unbounded text, fabricated
// labels, or diagnostics keys the create route never accepted.
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const trimmed = (v, max) => text(typeof v === 'string' ? v.trim() : '', max);
function realDate(v) {
  const d = v instanceof Date ? v : typeof v === 'string' && v.length <= 40 ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}
const DIAGNOSTIC_CAPS = { userAgent: 500, url: 2000, appVersion: 50 };
function diagnosticsView(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {};
  for (const [key, max] of Object.entries(DIAGNOSTIC_CAPS)) {
    if (typeof v[key] === 'string') out[key] = v[key].slice(0, max);
  }
  return Object.keys(out).length ? out : null;
}

function toItem(type, doc, users) {
  const u = users.get(String(doc.userId));
  const reason = doc.reason === 'device_abuse' || doc.reason === 'admin' ? doc.reason : null;
  const accountsOnDevice =
    Number.isInteger(doc.accountsOnDevice) && doc.accountsOnDevice >= 0
      ? Math.min(doc.accountsOnDevice, 1_000_000)
      : null;
  const item = {
    id: String(doc._id),
    type,
    status: SUPPORT_STATUSES.includes(doc.status) ? doc.status : 'open',
    createdAt: realDate(doc.createdAt)?.toISOString() ?? null,
    updatedAt: realDate(doc.updatedAt)?.toISOString() ?? null,
    user: u
      ? {
          id: String(u._id),
          name: trimmed(u.name, 120),
          email: u.isGuest === true ? null : trimmed(u.email, 254) || trimmed(u.googleEmail, 254) || null,
          avatarUrl: publicAvatarUrl(u) ?? safePictureUrl(u.googlePictureUrl),
        }
      : null, // account deleted since
    title: type === 'issue' ? text(doc.title, 200) : type === 'abuse' ? 'Restore access request' : null,
    message:
      type === 'issue' ? text(doc.description, 10000)
      : type === 'abuse'
        ? reason === 'device_abuse'
          ? accountsOnDevice !== null
            ? `Account blocked automatically: ${accountsOnDevice} accounts were created from the same device. The user asked for access to be restored.`
            : 'Account blocked automatically: too many accounts were created from the same device. The user asked for access to be restored.'
          : reason === 'admin'
            ? 'Account blocked by an admin. The user asked for access to be restored.'
            : 'Restore access was requested for a blocked account. The user asked for access to be restored.'
        : text(doc.message, 5000),
    rating:
      type === 'feedback' && Number.isInteger(doc.rating) && doc.rating >= 1 && doc.rating <= 5
        ? doc.rating
        : null,
    diagnostics: type === 'issue' ? diagnosticsView(doc.diagnostics) : null,
    // Restore requests only: how the block happened, for the admin's decision.
    reason: type === 'abuse' ? reason : undefined,
    accountsOnDevice: type === 'abuse' ? accountsOnDevice : undefined,
  };
  return item;
}

async function usersFor(docs) {
  const ids = [...new Set(docs.map((d) => String(d.userId)).filter((id) => mongoose.isValidObjectId(id)))];
  if (!ids.length) return new Map();
  const rows = await User.find({ _id: { $in: ids } }, 'name email googleEmail googlePictureUrl avatarKey isGuest').lean();
  return new Map(rows.map((u) => [String(u._id), u]));
}

/** Mongo filter for "older than the cursor position" in newest-first order. */
function beforeCursor(cursor) {
  if (!cursor) return {};
  const at = new Date(cursor.at);
  if (Number.isNaN(at.getTime()) || !mongoose.isValidObjectId(cursor.id)) throw errors.validation('Invalid cursor', { field: 'cursor' });
  const id = new mongoose.Types.ObjectId(cursor.id);
  return { $or: [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: id } }] };
}

/** Status counts for the selected type(s), ignoring the status filter. */
export async function inboxCounts(types = INBOX_TYPES) {
  const counts = Object.fromEntries(SUPPORT_STATUSES.map((s) => [s, 0]));
  const groups = await Promise.all(types.map((type) => MODELS[type].aggregate([
    { $group: { _id: { $cond: [{ $in: ['$status', ['read', 'resolved']] }, '$status', 'open'] }, n: { $sum: 1 } } },
  ])));
  for (const row of groups.flat()) {
    if (Object.hasOwn(counts, row._id) && Number.isFinite(row.n) && row.n > 0) counts[row._id] += Math.min(Math.trunc(row.n), 1_000_000_000);
  }
  return counts;
}

/** All three collections already index status. The overview only needs open tickets. */
export async function inboxOpenCount() {
  const counts = await Promise.all(INBOX_TYPES.map((type) =>
    MODELS[type].countDocuments({ status: openFilter() })));
  return counts.reduce((total, count) => total + count, 0);
}

/**
 * Lists the inbox, newest first.
 * @param {{ type?: 'all'|'feedback'|'issue'|'abuse', status?: 'all'|'open'|'read'|'resolved', cursor?: string, limit?: string }} q
 */
export async function listInbox({ type = 'all', status = 'all', cursor, limit } = {}) {
  const types = type === 'all' ? INBOX_TYPES : [type];
  const n = parseLimit(limit);
  const position = decodeCursor(cursor);
  const filter = { ...beforeCursor(position) };
  if (status === 'open') filter.status = openFilter();
  else if (status !== 'all') filter.status = status;
  if (filter.$or && filter.status) {
    filter.$and = [{ $or: filter.$or }, { status: filter.status }];
    delete filter.$or;
    delete filter.status;
  }

  // Take n+1 from each collection, merge, keep n.
  // Counts don't depend on the page. Run both reads together, bounded by the
  // three inbox collections. Access-request device hashes stay in MongoDB.
  const [lists, counts] = await Promise.all([
    Promise.all(types.map(async (kind) => {
      const rows = await MODELS[kind].find(filter, FIELDS[kind])
        .sort({ createdAt: -1, _id: -1 }).limit(n + 1).lean();
      return rows.map((doc) => ({ type: kind, doc }));
    })),
    inboxCounts(types),
  ]);
  const merged = lists.flat().sort((a, b) => {
    const at = realDate(a.doc.createdAt)?.getTime() ?? -Infinity;
    const bt = realDate(b.doc.createdAt)?.getTime() ?? -Infinity;
    if (bt !== at) return bt - at;
    return String(b.doc._id) > String(a.doc._id) ? 1 : String(b.doc._id) < String(a.doc._id) ? -1 : 0;
  });
  const page = merged.slice(0, n);
  const users = await usersFor(page.map((p) => p.doc));
  const last = page[page.length - 1];
  return {
    items: page.map((p) => toItem(p.type, p.doc, users)),
    nextCursor:
      merged.length > n && last && realDate(last.doc.createdAt)
        ? encodeCursor({ at: realDate(last.doc.createdAt).toISOString(), id: String(last.doc._id) })
        : null,
    counts,
  };
}

/** Moves one item to a new status. 404 when it doesn't exist. */
export async function setInboxStatus(type, id, status) {
  const Model = MODELS[type];
  if (!Model || !mongoose.isValidObjectId(id)) throw errors.notFound('Inbox item');
  const doc = await Model.findOneAndUpdate({ _id: id }, { $set: { status } }, { returnDocument: 'after' }).select(FIELDS[type]).lean();
  if (!doc) throw errors.notFound('Inbox item');
  return toItem(type, doc, await usersFor([doc]));
}

