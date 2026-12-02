/**
 * Admin support inbox: Help & Support feedback and "Report an issue"
 * submissions in one newest-first list, with a simple status workflow
 * (open → read → resolved) for the Admin panel.
 *
 * Feedback and issues live in two collections; the list merges them by
 * (createdAt, _id) so a cursor page is stable while new items arrive.
 */
import { mongoose } from '../db/mongo.js';
import { Feedback, Issue, SUPPORT_STATUSES } from '../db/models/ops.js';
import { User } from '../db/models/account.js';
import { errors } from '../lib/errors.js';
import { encodeCursor, decodeCursor, parseLimit } from '../lib/pagination.js';
import { safePictureUrl } from '../lib/pictureUrl.js';
import { publicAvatarUrl } from './files.js';

export const INBOX_TYPES = ['feedback', 'issue'];
const MODELS = { feedback: Feedback, issue: Issue };

function toItem(type, doc, users) {
  const u = users.get(String(doc.userId));
  return {
    id: String(doc._id),
    type,
    status: doc.status ?? 'open',
    createdAt: doc.createdAt?.toISOString?.() ?? null,
    updatedAt: doc.updatedAt?.toISOString?.() ?? null,
    user: u
      ? {
          id: String(u._id),
          name: u.name,
          email: u.isGuest ? null : u.email ?? u.googleEmail ?? null,
          avatarUrl: u.avatarKey ? publicAvatarUrl(u) : safePictureUrl(u.googlePictureUrl),
        }
      : null, // account deleted since
    title: type === 'issue' ? doc.title : null,
    message: type === 'issue' ? doc.description : doc.message,
    rating: type === 'feedback' ? doc.rating ?? null : null,
    diagnostics: type === 'issue' ? doc.diagnostics ?? null : null,
  };
}

async function usersFor(docs) {
  const ids = [...new Set(docs.map((d) => String(d.userId)))];
  if (!ids.length) return new Map();
  const rows = await User.find({ _id: { $in: ids } }, 'name email googleEmail googlePictureUrl avatarKey isGuest updatedAt').lean();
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
  for (const type of types) {
    const rows = await MODELS[type].aggregate([{ $group: { _id: { $ifNull: ['$status', 'open'] }, n: { $sum: 1 } } }]);
    for (const r of rows) if (r._id in counts) counts[r._id] += r.n;
  }
  return counts;
}

/** Unhandled items across both kinds (Overview card). */
export async function inboxOpenCount() {
  return (await inboxCounts()).open;
}

/**
 * Lists the inbox, newest first.
 * @param {{ type?: 'all'|'feedback'|'issue', status?: 'all'|'open'|'read'|'resolved', cursor?: string, limit?: string }} q
 */
export async function listInbox({ type = 'all', status = 'all', cursor, limit } = {}) {
  const types = type === 'all' ? INBOX_TYPES : [type];
  const n = parseLimit(limit);
  const position = decodeCursor(cursor);
  const filter = { ...beforeCursor(position) };
  // Old docs from before the status field count as "open".
  if (status === 'open') filter.status = { $in: ['open', null] };
  else if (status !== 'all') filter.status = status;
  if (filter.$or && filter.status) {
    filter.$and = [{ $or: filter.$or }, { status: filter.status }];
    delete filter.$or;
    delete filter.status;
  }

  // Take n+1 from each collection, merge, keep n.
  const lists = await Promise.all(types.map(async (t) => (await MODELS[t].find(filter).sort({ createdAt: -1, _id: -1 }).limit(n + 1).lean()).map((doc) => ({ type: t, doc }))));
  const merged = lists.flat().sort((a, b) => b.doc.createdAt - a.doc.createdAt || (String(b.doc._id) > String(a.doc._id) ? 1 : -1));
  const page = merged.slice(0, n);
  const users = await usersFor(page.map((p) => p.doc));
  const last = page[page.length - 1];
  return {
    items: page.map((p) => toItem(p.type, p.doc, users)),
    nextCursor: merged.length > n && last ? encodeCursor({ at: last.doc.createdAt.toISOString(), id: String(last.doc._id) }) : null,
    counts: await inboxCounts(types),
  };
}

/** Moves one item to a new status. 404 when it doesn't exist. */
export async function setInboxStatus(type, id, status) {
  const Model = MODELS[type];
  if (!Model || !mongoose.isValidObjectId(id)) throw errors.notFound('Inbox item');
  const doc = await Model.findOneAndUpdate({ _id: id }, { $set: { status } }, { returnDocument: 'after' }).lean();
  if (!doc) throw errors.notFound('Inbox item');
  return toItem(type, doc, await usersFor([doc]));
}

