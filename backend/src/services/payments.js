/**
 * Token packs and payments ("pay ₹X, get Y tokens") — manual UPI, no gateway.
 *
 * Flow:
 *   1. createTopup     user picks a pack -> order with a B0SS Payment ID (PAY-XXXXXX)
 *                      and a UPI link: upi://pay?pa=<UPI_ID>&pn=B0SS&am=<amount>&cu=INR&tn=B0SS PAY-XXXXXX.
 *                      The Payment ID rides in the UPI note, so most bank / UPI apps
 *                      show it next to the credit; the admin matches on it.
 *                      The frontend shows it as a QR (and an "open UPI app" button on phones).
 *                      Only the UPI ID is ever sent; no bank details exist on the server.
 *   2. submitPayment   user types the 12-digit UPI transaction id (UTR) from their UPI app.
 *                      Format checked; a UTR can be claimed only once (unique index).
 *                      -> pending_review + "verified within 24 hours" notice (user's language).
 *   3. reviewPayment   an admin checks the bank app and approves or rejects in
 *                      Admin -> Payments. Approve credits the pack's tokens EXACTLY ONCE
 *                      (atomic status switch); both outcomes notify the user. Audited.
 *
 * Payments are India-only for now (UPI is rupees from Indian accounts). Users
 * elsewhere can use B0SS normally but see "payments from your country are
 * coming soon" instead of a QR; the region comes from the browser (timezone /
 * locale) and createTopup refuses anything but IN.
 *
 * PAYMENT_PROVIDER=off hides buying. Any other value = manual UPI.
 */
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { tokenPacks } from '../config/pricing.js';
import { paymentMessage } from '../config/paymentMessages.js';
import { AppError, errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { decodeCursor, encodeCursor, isoOrNull, parseLimit } from '../lib/pagination.js';
import { Types } from '../db/mongo.js';
import { WalletTransaction, Topup } from '../db/models/ops.js';
import { User } from '../db/models/account.js';
import { safePictureUrl } from '../lib/pictureUrl.js';
import { publicAvatarUrl } from './files.js';
import { fxRates } from './fx.js';

export const PAYMENT_REGIONS = Object.freeze(['IN']);
const UTR_RE = /^\d{12}$/;
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

// Payee config coerces at the source like every other money value: an
// env typo (whitespace-only or malformed UPI_ID) must never enable
// payments and hand out a QR paying a blank/unpayable id, and the
// payee name is bounded control-free text with the B0SS fallback.
// A padded valid id trims to the exact payee the link and screen show.
const UPI_ID_RE = /^[A-Za-z0-9._-]{1,64}@[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;
const cleanUpiId = (v) => {
  const text = typeof v === 'string' ? v.trim() : '';
  return UPI_ID_RE.test(text) ? text : '';
};
const cleanPayeeName = (v) => {
  const text = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) : '';
  return text || 'B0SS';
};
const upiId = () => cleanUpiId(config.UPI_ID);
const payeeName = () => cleanPayeeName(config.UPI_PAYEE_NAME);

const manualEnabled = () => String(config.PAYMENT_PROVIDER ?? '').toLowerCase() !== 'off' && Boolean(upiId());
export const gatewayConfigured = () => (manualEnabled() ? 'manual_upi' : null);

/** Short, human-readable Payment ID, e.g. PAY-7KQ2MX (32^6 ~ 1 billion values). */
export function newPaymentId() {
  const bytes = crypto.randomBytes(6);
  return `PAY-${[...bytes].map((b) => REF_ALPHABET[b % REF_ALPHABET.length]).join('')}`;
}

/** A Payment ID no other top-up uses (the unique index is the final guard). */
async function uniquePaymentId() {
  for (let i = 0; i < 5; i++) {
    const id = newPaymentId();
    if (!(await Topup.exists({ provider: 'manual_upi', providerOrderId: id }))) return id;
  }
  return `PAY-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

/** 49900 paise -> "499.00" (what UPI's am= wants). */
const rupees = (minor) => (minor / 100).toFixed(2);

export function upiLink({ amountMinor, ref }) {
  const q = new URLSearchParams({ pa: upiId(), pn: payeeName(), am: rupees(amountMinor), cu: 'INR', tn: `B0SS ${ref}` });
  // URLSearchParams encodes "@" as %40; UPI apps accept both, keep the ID readable.
  return `upi://pay?${q.toString().replace(/%40/g, '@')}`;
}

async function notifyUser(userId, kind, vars) {
  const user = await User.findById(userId, { language: 1 }).lean().catch(() => null);
  const title = paymentMessage(user?.language, kind, vars);
  const { notify } = await import('./agentCore.js');
  await notify(String(userId), { type: 'payment', title }).catch(() => {});
  return title;
}

// ---------------------------------------------------------------------------
// Wallet API (user)
// ---------------------------------------------------------------------------

// Stored balances coerce at the source like every other money row
// below: a torn credits/balanceMinor (string, object, NaN, Infinity,
// negative, fractional, absurd) must read as a bounded whole number,
// never NaN/Infinity posing as a real balance. Caps match the
// purchase/transaction mappers (MAX_TOKENS) and the admin money cap.
const MAX_TOKENS = 1_000_000_000;
const MAX_BALANCE_MINOR = 1_000_000_000;
const rowOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const boundedInt = (v, max) => (typeof v === 'number' && Number.isFinite(v)
  ? Math.max(-max, Math.min(Math.trunc(v), max))
  : 0);
const walletCurrency = () => {
  const currency = typeof config.WALLET_CURRENCY === 'string'
    ? config.WALLET_CURRENCY.trim().toUpperCase() : '';
  return /^[A-Z]{3}$/.test(currency) ? currency : 'INR';
};

export async function getWallet(user) {
  const row = rowOf(user);
  const tokens = Math.max(0, boundedInt(row.credits, MAX_TOKENS));
  const provider = gatewayConfigured();
  return {
    tokens,
    credits: tokens, // older field name kept for API compatibility
    balance: { amount: Math.max(0, boundedInt(row.balanceMinor, MAX_BALANCE_MINOR)), currency: walletCurrency() }, // total paid, informational
    paymentsAvailable: Boolean(provider),
    provider,
    paymentRegions: PAYMENT_REGIONS,
    packs: tokenPacks().map((p) => ({ ...p, credits: p.tokens })),
    fx: fxRates(),
    minCustomAmount: null,
  };
}

// Same caps/tokens the frontend payment/wallet rows enforce, applied
// at the source so no client receives a raw stored money row: ids land
// in /wallet/topups/:id and approve/reject routes, a junk status must
// never read as pending_review (decidable) or succeeded (approved),
// and a junk stored date must read null instead of throwing in
// toISOString and 500'ing the whole money screen.
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PACK_ID = /^[a-z0-9_-]{1,40}$/; // same shape pricing.js accepts
const PROVIDER = /^[a-z][a-z0-9_-]{0,40}$/;
const PURCHASE_STATUSES = new Set(['awaiting_payment', 'pending_review', 'succeeded', 'rejected', 'pending', 'failed']);
const TX_TYPES = new Set(['topup', 'usage', 'refund']);
const TX_STATUSES = new Set(['pending', 'succeeded', 'failed']);

const safeId = (v) => {
  const text = v && typeof v === 'object' && typeof v.toHexString === 'function'
    ? v.toHexString()
    : typeof v === 'string' ? v : '';
  return SAFE_SEGMENT.test(text) ? text : '';
};
const safeRef = (v) => (typeof v === 'string' && SAFE_REF.test(v.trim()) ? v.trim() : null);
const cappedText = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const dateOrNull = (v) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString() : isoOrNull(v));

function moneyOrNull(v) {
  const m = rowOf(v);
  if (typeof m.amount !== 'number' || !Number.isFinite(m.amount) || m.amount < 0) return null;
  const currency = typeof m.currency === 'string' ? m.currency.trim().toUpperCase() : '';
  return /^[A-Z]{3}$/.test(currency) ? { amount: Math.trunc(m.amount), currency } : null;
}

/**
 * The spendable value of a top-up row, or null when the stored row is
 * torn (junk/negative/fractional/unsafe credits or amount). Every path
 * that moves money or flips payment state checks this BEFORE the state
 * change: previously reviewPayment claimed succeeded/rejected first and
 * then threw on credits.toLocaleString, wedging the payment with no
 * tokens credited and no way to re-review, and a negative stored
 * credits would have $inc'd straight out of the user's balance.
 */
export function topupValue(row) {
  const r = rowOf(row);
  if (!Number.isSafeInteger(r.credits) || r.credits < 1) return null;
  // Raw amount must already be whole minor units; moneyOrNull truncates
  // for display, but moving money never silently rounds a torn value.
  if (!Number.isSafeInteger(rowOf(r.amount).amount) || rowOf(r.amount).amount < 1) return null;
  const amount = moneyOrNull(r.amount);
  if (!amount) return null;
  return { credits: r.credits, amount };
}

const paymentDamaged = () => errors.conflict(
  'This purchase record is damaged and cannot be processed. Please contact support.',
  'payment_damaged',
);

/** Cursor for a page boundary, or null when the boundary row is torn
 *  (junk date / non-hex id): paging ends instead of 500'ing or handing
 *  back a cursor cursorPosition would reject. */
function boundaryCursor(date, id) {
  const at = dateOrNull(date);
  const hex = safeId(id);
  return at && /^[a-f0-9]{24}$/i.test(hex) ? encodeCursor(`${at}|${hex}`) : null;
}

export function toPurchase(t) {
  const row = rowOf(t);
  const id = safeId(row._id);
  const ref = safeRef(row.providerOrderId);
  return {
    id,
    topupId: id,
    orderRef: ref,
    paymentId: ref,
    status: PURCHASE_STATUSES.has(row.status) ? row.status : 'unknown',
    tokens: Math.max(0, boundedInt(row.credits, MAX_TOKENS)),
    amount: moneyOrNull(row.amount),
    packId: typeof row.packId === 'string' && PACK_ID.test(row.packId) ? row.packId : null,
    provider: typeof row.provider === 'string' && PROVIDER.test(row.provider) ? row.provider : null,
    utr: typeof row.utr === 'string' && UTR_RE.test(row.utr) ? row.utr : null,
    submittedAt: dateOrNull(row.submittedAt),
    reviewedAt: dateOrNull(row.reviewedAt),
    createdAt: dateOrNull(row.createdAt),
  };
}

export async function createTopup(userId, { packId, region }) {
  if (!manualEnabled()) throw errors.paymentsUnavailable();
  if (!PAYMENT_REGIONS.includes(String(region ?? '').toUpperCase())) {
    throw new AppError(403, 'region_unavailable', 'Payments from your country are not accepted yet. They are coming soon.');
  }
  const pack = tokenPacks().find((p) => p.id === packId);
  if (!pack) throw errors.validation('Unknown pack', { field: 'packId' });

  // Reuse the user's open order for the same pack, so tapping Buy twice never makes two.
  let topup = await Topup.findOne({ userId, packId: pack.id, provider: 'manual_upi', status: 'awaiting_payment', 'amount.amount': pack.price.amount });
  if (topup && !topupValue(topup)) {
    // Torn open order (junk credits/currency): nothing is paid against
    // it yet and the pack is known, so repair it to the pack's value
    // instead of handing back an order submitPayment must refuse.
    topup.credits = pack.tokens;
    topup.amount = pack.price;
    await topup.save();
  }
  if (!topup) {
    topup = await Topup.create({ userId, packId: pack.id, amount: pack.price, credits: pack.tokens, provider: 'manual_upi', providerOrderId: await uniquePaymentId(), status: 'awaiting_payment' });
  }
  return {
    ...toPurchase(topup.toObject()),
    provider: 'manual_upi',
    upiId: upiId(),
    payeeName: payeeName(),
    upiLink: upiLink({ amountMinor: topup.amount.amount, ref: topup.providerOrderId }),
  };
}

const duplicateUtr = () => errors.conflict('This UPI transaction ID has already been used.', 'duplicate_utr');
const alreadySubmitted = () => errors.conflict('This payment was already submitted.', 'already_submitted');

/** The user sends the UPI transaction id (UTR) after paying. */
export async function submitPayment(userId, topupId, { utr }) {
  const clean = String(utr ?? '').replace(/\s+/g, '');
  if (!UTR_RE.test(clean)) throw errors.validation('Enter the 12-digit UPI transaction ID (UTR) from your UPI app.', { field: 'utr' });
  const topup = await Topup.findOne({ _id: topupId, userId }).catch(() => null);
  if (!topup) throw errors.notFound('Purchase');
  if (topup.status !== 'awaiting_payment') throw alreadySubmitted();
  // Refuse a torn row before flipping it to pending_review, where the
  // same junk would wedge the admin review after the claim.
  const value = topupValue(topup);
  if (!value) throw paymentDamaged();
  if (await Topup.exists({ utr: clean })) throw duplicateUtr();
  let updated;
  try {
    updated = await Topup.findOneAndUpdate(
      { _id: topup._id, status: 'awaiting_payment' },
      { $set: { status: 'pending_review', utr: clean, submittedAt: new Date() } },
      { returnDocument: 'after' },
    );
  } catch (err) {
    if (err?.code === 11000) throw duplicateUtr();
    throw err;
  }
  if (!updated) throw alreadySubmitted();
  await WalletTransaction.create({
    userId: topup.userId,
    type: 'topup',
    description: `${packName(topup.packId)}: ${value.credits.toLocaleString('en-IN')} tokens (awaiting verification)`,
    amount: value.amount,
    credits: 0,
    status: 'pending',
    topupId: topup._id,
  });
  const message = await notifyUser(userId, 'submitted');
  const { recordActivity } = await import('./activity.js');
  await recordActivity(userId, 'payment_submitted', { meta: { outcome: 'pending_review' } });
  return { ...toPurchase(updated.toObject()), message };
}

/** Status of one of the user's own purchases. */
export async function getTopup(userId, topupId) {
  const t = await Topup.findOne({ _id: topupId, userId }).lean().catch(() => null);
  if (!t) throw errors.notFound('Purchase');
  return toPurchase(t);
}

function packName(packId) {
  return tokenPacks().find((p) => p.id === packId)?.name ?? 'Token pack';
}

/**
 * Cursor position for the payment lists: `<ISO date>|<_id>`, newest
 * first. The position is applied in the database query (with _id as
 * the tiebreak in both sort and filter), so a page costs one page of
 * rows however long the history grows, rows sharing a timestamp page
 * exactly once, and no older row sits beyond an in-memory fetch cap.
 * A tampered cursor is a validation error, never a silent first page.
 */
function cursorPosition(cursor) {
  if (!cursor) return null;
  const after = decodeCursor(cursor);
  const sep = typeof after === 'string' ? after.lastIndexOf('|') : -1;
  const at = sep > 0 ? new Date(after.slice(0, sep)) : new Date(NaN);
  const id = sep > 0 ? after.slice(sep + 1) : '';
  if (Number.isNaN(at.getTime()) || !/^[a-f0-9]{24}$/i.test(id)) {
    throw errors.validation('Invalid cursor', { field: 'cursor' });
  }
  return { at, id: new Types.ObjectId(id) };
}

const afterCursor = (field, pos) => ({
  $or: [{ [field]: { $lt: pos.at } }, { [field]: pos.at, _id: { $lt: pos.id } }],
});

export async function listTransactions(userId, { cursor, limit }) {
  const size = parseLimit(limit);
  const pos = cursorPosition(cursor);
  const filter = pos ? { userId, ...afterCursor('createdAt', pos) } : { userId };
  // One extra row tells us whether a next page exists.
  const rows = await WalletTransaction.find(filter).sort({ createdAt: -1, _id: -1 }).limit(size + 1).lean();
  const page = {
    items: rows.slice(0, size),
    nextCursor: rows.length > size ? boundaryCursor(rows[size - 1].createdAt, rows[size - 1]._id) : null,
  };
  const topupIds = page.items.map((t) => t.topupId).filter(Boolean);
  const refs = topupIds.length ? await Topup.find({ _id: { $in: topupIds } }, { providerOrderId: 1 }).lean() : [];
  const refOf = new Map(refs.map((r) => [String(r._id), safeRef(r.providerOrderId)]));
  return {
    items: page.items.map((raw) => {
      const t = rowOf(raw);
      const credits = boundedInt(t.credits, MAX_TOKENS);
      return {
        id: safeId(t._id),
        type: TX_TYPES.has(t.type) ? t.type : 'unknown',
        description: cappedText(t.description, 200) ?? '',
        amount: moneyOrNull(t.amount),
        credits,
        tokens: credits,
        status: TX_STATUSES.has(t.status) ? t.status : 'unknown',
        paymentId: t.topupId ? refOf.get(String(t.topupId)) ?? null : null,
        createdAt: dateOrNull(t.createdAt),
      };
    }),
    nextCursor: page.nextCursor,
  };
}

// ---------------------------------------------------------------------------
// Admin -> Payments
// ---------------------------------------------------------------------------

const ADMIN_FILTERS = Object.assign(Object.create(null), {
  pending: { status: 'pending_review' },
  approved: { status: 'succeeded', provider: 'manual_upi' },
  rejected: { status: 'rejected' },
  all: { provider: 'manual_upi', status: { $in: ['pending_review', 'succeeded', 'rejected'] } },
});

const escapeRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Search box: a Payment ID (PAY-…), a UTR (digits) or an email / name.
 * Searching looks across every status, so a reviewed payment is still found.
 */
async function searchFilter(q) {
  const term = String(q ?? '').trim().slice(0, 100);
  if (!term) return null;
  const re = new RegExp(escapeRe(term), 'i');
  const users = await User.find({ $or: [{ email: re }, { googleEmail: re }, { name: re }] }, { _id: 1 }).limit(200).lean();
  const or = [{ providerOrderId: re }, { utr: re }];
  if (users.length) or.push({ userId: { $in: users.map((u) => u._id) } });
  // ObjectId, not the raw string: the list query is an aggregation
  // $match, which (unlike find) does not cast hex strings for us.
  if (/^[a-f0-9]{24}$/i.test(term)) or.push({ userId: new Types.ObjectId(term) });
  return { $or: or };
}

export async function adminListPayments({ status = 'pending', cursor, limit, q } = {}) {
  const search = await searchFilter(q);
  const base = search ? ADMIN_FILTERS.all : ADMIN_FILTERS[status] ?? ADMIN_FILTERS.pending;
  const filter = search ? { $and: [base, search] } : base;
  const size = parseLimit(limit);
  const pos = cursorPosition(cursor);
  // Sort and cursor share one key — effective date (submittedAt, else
  // createdAt for legacy rows) then _id — applied in the database, so
  // every matching payment is reachable however many newer ones exist.
  const pipeline = [
    { $match: filter },
    { $addFields: { _eff: { $ifNull: ['$submittedAt', '$createdAt'] } } },
    ...(pos ? [{ $match: afterCursor('_eff', pos) }] : []),
    { $sort: { _eff: -1, _id: -1 } },
    { $limit: size + 1 },
  ];
  const rows = await Topup.aggregate(pipeline);
  const page = {
    items: rows.slice(0, size),
    nextCursor: rows.length > size ? boundaryCursor(rows[size - 1]._eff, rows[size - 1]._id) : null,
  };
  const users = await User.find({ _id: { $in: page.items.map((t) => t.userId) } }, { name: 1, email: 1, googleEmail: 1, avatarKey: 1, googlePictureUrl: 1 }).lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  const counts = Object.fromEntries(
    await Promise.all(['pending', 'approved', 'rejected'].map(async (k) => [k, await Topup.countDocuments(ADMIN_FILTERS[k])])),
  );
  return {
    items: page.items.map((t) => {
      const u = byId.get(String(t.userId));
      return {
        ...toPurchase(t),
        packName: packName(t.packId),
        reviewedBy: cappedText(t.reviewedBy, 254),
        reviewNote: cappedText(t.reviewNote, 300),
        // Same avatar rule as every other screen: uploaded avatar first
        // (signed URL), else the sanitised Google picture. There is no
        // raw avatarUrl field on User — never pass one through.
        user: u ? { id: safeId(u._id), name: cappedText(u.name, 120), email: cappedText(u.googleEmail, 254) ?? cappedText(u.email, 254), avatarUrl: publicAvatarUrl(u) ?? safePictureUrl(u.googlePictureUrl) } : null,
      };
    }),
    nextCursor: page.nextCursor,
    counts,
    query: search ? String(q).trim().slice(0, 100) : null,
  };
}

/**
 * Approve or reject one submitted payment. Approve credits tokens exactly once:
 * the pending_review -> succeeded switch is atomic, so a double click or two
 * admins at once can never credit twice.
 */
export async function reviewPayment(admin, topupId, { decision, note }) {
  const actorEmail = String(admin.googleEmail || admin.email || '').toLowerCase();
  const next = decision === 'approve' ? 'succeeded' : 'rejected';
  // Approve validates the row's value BEFORE claiming it, and the claim
  // filter pins that exact value, so a torn row stays pending_review
  // for support instead of wedging as succeeded with nothing credited.
  // Reject never touches the value: a damaged row can always be refused.
  let value = null;
  if (next === 'succeeded') {
    const existing = await Topup.findById(topupId).lean().catch(() => null);
    if (!existing) throw errors.notFound('Payment');
    if (existing.status !== 'pending_review') {
      throw errors.conflict('This payment was already reviewed.', 'already_reviewed');
    }
    value = topupValue(existing);
    if (!value) throw paymentDamaged();
  }
  const claimed = await Topup.findOneAndUpdate(
    {
      _id: topupId, status: 'pending_review',
      ...(value ? { credits: value.credits, 'amount.amount': value.amount.amount } : {}),
    },
    { $set: { status: next, reviewedBy: actorEmail, reviewedAt: new Date(), reviewNote: note ? String(note).slice(0, 300) : null } },
    { returnDocument: 'after' },
  ).catch(() => null);
  if (!claimed) {
    const exists = await Topup.exists({ _id: topupId }).catch(() => null);
    if (!exists) throw errors.notFound('Payment');
    throw errors.conflict('This payment was already reviewed.', 'already_reviewed');
  }

  const { recordActivity } = await import('./activity.js');
  if (next === 'succeeded') {
    const desc = `${packName(claimed.packId)}: ${value.credits.toLocaleString('en-IN')} tokens`;
    await User.updateOne({ _id: claimed.userId }, { $inc: { credits: value.credits, balanceMinor: value.amount.amount }, $set: { rechargedAt: new Date() } });
    const moved = await WalletTransaction.updateMany({ topupId: claimed._id, status: 'pending' }, { $set: { status: 'succeeded', credits: value.credits, description: desc } });
    if (!moved.modifiedCount) {
      await WalletTransaction.create({ userId: claimed.userId, type: 'topup', description: desc, amount: value.amount, credits: value.credits, status: 'succeeded', topupId: claimed._id });
    }
    await notifyUser(claimed.userId, 'approved', { tokens: value.credits.toLocaleString('en-IN') });
    await recordActivity(admin._id, 'payment_approved', { meta: { email: actorEmail, outcome: String(claimed._id) } });
    // Hunter-depth round: a hunt that paused for balance resumes now that
    // the balance is back. Fire-and-forget — a resume hiccup never fails
    // the payment.
    const { resumePausedHunts } = await import('./agent.js').catch(() => ({}));
    if (resumePausedHunts) resumePausedHunts(String(claimed.userId), { source: 'topup_approved' }).catch((err) => logger.warn({ err: err.message }, 'resumePausedHunts failed after top-up approve'));
  } else {
    await WalletTransaction.updateMany({ topupId: claimed._id, status: 'pending' }, { $set: { status: 'failed', description: `${packName(claimed.packId)}: payment not verified` } });
    await notifyUser(claimed.userId, 'rejected');
    await recordActivity(admin._id, 'payment_rejected', { meta: { email: actorEmail, outcome: String(claimed._id) } });
  }
  return { ...toPurchase(claimed.toObject()), reviewedBy: actorEmail };
}

/** Largest single admin token grant (10M tokens). */
export const MAX_TOKEN_GRANT = 10_000_000;

/**
 * Grant tokens to any user, directly from the Admin panel (no payment).
 * Same crediting shape as the top-up approve path: one atomic $inc on the
 * user's balance + rechargedAt, a WalletTransaction row, and an audit event
 * on the admin. Each call grants exactly once; the frontend disables the
 * button while the request is in flight so a double click can't grant twice.
 */
export async function grantTokens(admin, userId, { amount }) {
  const n = Number(amount);
  if (!Number.isInteger(n) || n < 1 || n > MAX_TOKEN_GRANT) {
    throw errors.validation(`Amount must be a whole number of tokens between 1 and ${MAX_TOKEN_GRANT.toLocaleString('en-IN')}.`, { field: 'amount' });
  }
  const target = await User.findById(userId, { email: 1, googleEmail: 1 }).lean();
  if (!target) throw errors.notFound('User');
  const updated = await User.findOneAndUpdate(
    { _id: userId },
    { $inc: { credits: n }, $set: { rechargedAt: new Date() } },
    { returnDocument: 'after', projection: { credits: 1 } },
  ).lean();
  await WalletTransaction.create({
    userId, type: 'topup', description: `Admin grant: ${n.toLocaleString('en-IN')} tokens`,
    credits: n, status: 'succeeded',
  });
  const { recordActivity } = await import('./activity.js');
  const targetEmail = String(target.googleEmail || target.email || '').toLowerCase();
  await recordActivity(admin._id, 'tokens_granted', { meta: { email: targetEmail, tokens: n } });
  // Hunter-depth round: a hunt that paused for balance resumes now that the
  // balance is back (same as the top-up approve path above).
  const { resumePausedHunts } = await import('./agent.js').catch(() => ({}));
  if (resumePausedHunts) resumePausedHunts(String(userId), { source: 'admin_grant' }).catch((err) => logger.warn({ err: err.message }, 'resumePausedHunts failed after admin grant'));
  return { userId: String(userId), granted: n, credits: updated?.credits ?? null };
}
