/**
 * Wallet, support tickets and the background job queue.
 */
import { mongoose, Schema, publicJson } from '../mongo.js';

const money = { amount: Number, currency: String };

const transactionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    type: { type: String, enum: ['topup', 'usage', 'refund'], required: true },
    description: { type: String, default: '' },
    amount: { type: new Schema(money, { _id: false }), default: null },
    credits: { type: Number, default: 0 },
    status: { type: String, enum: ['pending', 'succeeded', 'failed'], default: 'pending' },
    topupId: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, toJSON: publicJson(['userId', 'topupId', 'updatedAt']) },
);
transactionSchema.index({ userId: 1, createdAt: -1 });
export const WalletTransaction =
  mongoose.models.WalletTransaction || mongoose.model('WalletTransaction', transactionSchema);

/**
 * One token-pack purchase. Payment is manual UPI (no gateway):
 *   awaiting_payment  order created, QR shown, user hasn't sent a UTR yet
 *   pending_review    user submitted their 12-digit UPI transaction id (UTR)
 *   succeeded         an admin checked the bank and approved -> tokens credited once
 *   rejected          an admin could not find the payment
 * Older rows from the removed Razorpay/Stripe test integration keep their
 * provider value and old 'pending'/'failed' statuses; they are read-only history.
 */
const topupSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    packId: { type: String, default: null },
    amount: { type: new Schema(money, { _id: false }), required: true },
    credits: { type: Number, required: true },
    provider: { type: String, default: 'manual_upi' },
    // Order reference shown to the user and put in the UPI note, e.g. "B0SS-7KQ2M9XA".
    providerOrderId: { type: String, required: true },
    status: { type: String, enum: ['awaiting_payment', 'pending_review', 'succeeded', 'rejected', 'pending', 'failed'], default: 'awaiting_payment' },
    utr: { type: String, default: undefined },
    submittedAt: { type: Date, default: null },
    reviewedBy: { type: String, default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, default: null, maxlength: 300 },
    webhookEventId: { type: String, default: null },
  },
  { timestamps: true },
);
topupSchema.index({ provider: 1, providerOrderId: 1 }, { unique: true });
// The same UPI transaction can only ever be claimed once.
topupSchema.index({ utr: 1 }, { unique: true, partialFilterExpression: { utr: { $type: 'string' } } });
topupSchema.index({ status: 1, submittedAt: -1 });
export const Topup = mongoose.models.Topup || mongoose.model('Topup', topupSchema);

/**
 * Support inbox (Help & Support feedback, Report an issue). Admins work
 * through them in the Admin panel: open → read → resolved. `timestamps`
 * gives createdAt/updatedAt (updatedAt moves when the status changes).
 */
export const SUPPORT_STATUSES = ['open', 'read', 'resolved'];

const feedbackSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    message: { type: String, required: true, maxlength: 5000 },
    rating: { type: Number, min: 1, max: 5, default: null },
    status: { type: String, enum: SUPPORT_STATUSES, default: 'open' },
  },
  { timestamps: true },
);
feedbackSchema.index({ status: 1, createdAt: -1 });
feedbackSchema.index({ createdAt: -1 });
feedbackSchema.index({ userId: 1 });
export const Feedback = mongoose.models.Feedback || mongoose.model('Feedback', feedbackSchema);

const issueSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    title: { type: String, required: true, maxlength: 200 },
    description: { type: String, required: true, maxlength: 10000 },
    diagnostics: { type: Schema.Types.Mixed, default: null },
    status: { type: String, enum: SUPPORT_STATUSES, default: 'open' },
  },
  { timestamps: true },
);
issueSchema.index({ status: 1, createdAt: -1 });
issueSchema.index({ createdAt: -1 });
issueSchema.index({ userId: 1 });
export const Issue = mongoose.models.Issue || mongoose.model('Issue', issueSchema);

/**
 * Restore-access request: created automatically when an account is blocked
 * (too many accounts from one device, or by an admin), so the request is in
 * the Admin Inbox even if the user never writes to Support. One open request
 * per user; resolving it does not unblock the account — the admin does that
 * from the Users tab. Shown in the inbox as type 'abuse'.
 */
const abuseRequestSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    reason: { type: String, enum: ['device_abuse', 'admin'], required: true },
    deviceHash: { type: String, default: null },
    accountsOnDevice: { type: Number, default: 1 },
    status: { type: String, enum: SUPPORT_STATUSES, default: 'open' },
  },
  { timestamps: true },
);
abuseRequestSchema.index({ status: 1, createdAt: -1 });
abuseRequestSchema.index({ createdAt: -1 });
abuseRequestSchema.index({ userId: 1, status: 1 });
export const AbuseRequest = mongoose.models.AbuseRequest || mongoose.model('AbuseRequest', abuseRequestSchema);

/**
 * The durable job queue. A job is one unit of agent work (a hunt turn, a
 * sub-agent, a scheduled check, an export). Workers claim jobs by taking a
 * lease; a crashed worker's lease expires and another worker resumes the job
 * from its last checkpoint (stored in per-user storage, see jobs/checkpoint.js).
 */
const jobSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    kind: { type: String, required: true }, // 'turn' | 'subagent' | 'schedule' | 'export'
    chatId: { type: String, default: null },
    parentJobId: { type: Schema.Types.ObjectId, default: null },
    depth: { type: Number, default: 0 },
    title: { type: String, default: '' },
    payload: { type: Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ['queued', 'running', 'waiting', 'paused', 'done', 'failed', 'cancelled'],
      default: 'queued',
    },
    // Why a job is waiting, e.g. { approvalId } or { subagents: [jobId…] }.
    waitingFor: { type: Schema.Types.Mixed, default: null },
    result: { type: Schema.Types.Mixed, default: null },
    error: { type: Schema.Types.Mixed, default: null },
    attempts: { type: Number, default: 0 },
    runAfter: { type: Date, default: Date.now },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    cancelRequested: { type: Boolean, default: false },
    pauseRequested: { type: Boolean, default: false },
    usage: { type: Schema.Types.Mixed, default: () => ({ promptTokens: 0, completionTokens: 0, steps: 0 }) },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    // Set on jobs fired by the scheduler ("<scheduleId>@<run time>"). Unique, so a
    // schedule whose run was interrupted mid-fire can never enqueue the same run twice.
    dedupeKey: { type: String, default: undefined },
    // Place in the global hunt queue (first come, first served). Set once when
    // the job is created and never moved by pauses, approvals or retries, so a
    // hunt that already started never loses its turn to a newer one.
    queuedAt: { type: Date, default: function queuedAtDefault() { return this.runAfter ?? new Date(); } },
    // Last "Queued — position N" shown to the user (null once it runs).
    queuePosition: { type: Number, default: null },
  },
  { timestamps: true, minimize: false, toJSON: publicJson(['leaseOwner', 'leaseUntil', 'payload']) },
);
jobSchema.index({ status: 1, runAfter: 1 });
jobSchema.index({ userId: 1, createdAt: -1 });
jobSchema.index({ parentJobId: 1 });
jobSchema.index({ kind: 1, status: 1, queuedAt: 1 });
jobSchema.index({ dedupeKey: 1 }, { unique: true, sparse: true });
export const Job = mongoose.models.Job || mongoose.model('Job', jobSchema);

/**
 * Atomic spawn-cap reservations (Cycle 16). Count-then-enqueue raced:
 * parallel spawns each counted below the cap and all enqueued. A slot
 * row per (key, slotIndex) with a unique index makes acquisition a
 * single atomic insert (or steal of an expired row); caps hold under
 * any parallelism. Slots release on job terminal states and expire as
 * a backstop (renewed by the job heartbeat while running).
 */
const spawnSlotSchema = new Schema(
  {
    key: { type: String, required: true },
    slot: { type: Number, required: true },
    owner: { type: String, required: true },
    jobId: { type: String, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);
spawnSlotSchema.index({ key: 1, slot: 1 }, { unique: true });
spawnSlotSchema.index({ owner: 1 });
spawnSlotSchema.index({ jobId: 1 });
export const SpawnSlot = mongoose.models.SpawnSlot || mongoose.model('SpawnSlot', spawnSlotSchema);

/**
 * Schedules and one-time reminders. Kept in Mongo (not per-user files) so the
 * scheduler can find due work across all users with one indexed query, and so
 * they survive a wiped /data disk.
 *  - kind 'cron':     recurring hunt, `cron` + `timezone`, runs `prompt`
 *  - kind 'reminder': one-time wake-up for the agent in `chatId`, runs once
 * The scheduler claims a due row with a lease (leaseOwner/leaseUntil) exactly
 * like the job queue, so two workers never fire the same run.
 */
const scheduleSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    sid: { type: String, required: true, unique: true }, // public id, e.g. sch_… / rem_…
    kind: { type: String, enum: ['cron', 'reminder', 'goal', 'message'], required: true }, // message: a user's scheduled message
    goalId: { type: String, default: null }, // kind 'goal': the goal this run belongs to
    title: { type: String, default: '', maxlength: 200 },
    prompt: { type: String, default: '', maxlength: 4000 }, // cron: what to do; reminder: the note
    cron: { type: String, default: null },
    timezone: { type: String, default: 'Asia/Kolkata' },
    chatId: { type: String, default: null }, // reminder target; cron runs reuse one hunt
    status: { type: String, enum: ['active', 'paused', 'done', 'cancelled'], default: 'active' },
    nextRunAt: { type: Date, default: null },
    lastRunAt: { type: Date, default: null },
    runCount: { type: Number, default: 0 },
    fireFailures: { type: Number, default: 0 }, // consecutive fire() throws; dead-letters to paused
    busyRetries: { type: Number, default: 0 }, // consecutive busy-hunt waits; backs off, pauses after ~a day
    lastError: { type: String, default: null },
    createdByJobId: { type: Schema.Types.ObjectId, default: null },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
  },
  { timestamps: true },
);
scheduleSchema.index({ status: 1, nextRunAt: 1 });
scheduleSchema.index({ userId: 1, kind: 1, status: 1 });
export const Schedule = mongoose.models.Schedule || mongoose.model('Schedule', scheduleSchema);

/**
 * Feed showcase: a bug B0SS found whose platform report is PUBLICLY
 * disclosed (verified with the platform). Public fields only; the owning
 * account is kept for opt-out and is never shown. One row per submission.
 */
const disclosedSchema = new Schema(
  {
    submissionId: { type: Schema.Types.ObjectId, required: true, unique: true },
    userId: { type: Schema.Types.ObjectId, required: true, index: true }, // private: never returned publicly
    platform: { type: String, enum: ['hackerone', 'bugcrowd'], required: true },
    programName: { type: String, default: '' },
    title: { type: String, required: true, maxlength: 250 },
    severity: { type: String, default: 'none' },
    priority: { type: String, default: 'P5' }, // P1 (critical) … P4 (low), P5 informational
    timeline: { type: [new Schema({ at: Date, label: String }, { _id: false })], default: [] },
    disclosedAt: { type: Date, required: true },
    publicUrl: { type: String, required: true },
    verifiedVia: { type: String, enum: ['hackerone_api', 'bugcrowd_public_page'], required: true },
    verifiedAt: { type: Date, default: Date.now },
    optedOut: { type: Boolean, default: false },
    hiddenByAdmin: { type: Boolean, default: false },
  },
  { timestamps: true },
);
disclosedSchema.index({ optedOut: 1, hiddenByAdmin: 1, disclosedAt: -1 });
export const DisclosedFinding = mongoose.models.DisclosedFinding || mongoose.model('DisclosedFinding', disclosedSchema);
