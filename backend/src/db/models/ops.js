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

const topupSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    packId: { type: String, default: null },
    amount: { type: new Schema(money, { _id: false }), required: true },
    credits: { type: Number, required: true },
    provider: { type: String, enum: ['razorpay', 'stripe'], required: true },
    providerOrderId: { type: String, required: true },
    status: { type: String, enum: ['pending', 'succeeded', 'failed'], default: 'pending' },
    webhookEventId: { type: String, default: null },
  },
  { timestamps: true },
);
topupSchema.index({ provider: 1, providerOrderId: 1 }, { unique: true });
export const Topup = mongoose.models.Topup || mongoose.model('Topup', topupSchema);

const feedbackSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    message: { type: String, required: true, maxlength: 5000 },
    rating: { type: Number, min: 1, max: 5, default: null },
  },
  { timestamps: true },
);
export const Feedback = mongoose.models.Feedback || mongoose.model('Feedback', feedbackSchema);

const issueSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    title: { type: String, required: true, maxlength: 200 },
    description: { type: String, required: true, maxlength: 10000 },
    diagnostics: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: true },
);
export const Issue = mongoose.models.Issue || mongoose.model('Issue', issueSchema);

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
  },
  { timestamps: true, minimize: false, toJSON: publicJson(['leaseOwner', 'leaseUntil', 'payload']) },
);
jobSchema.index({ status: 1, runAfter: 1 });
jobSchema.index({ userId: 1, createdAt: -1 });
jobSchema.index({ parentJobId: 1 });
export const Job = mongoose.models.Job || mongoose.model('Job', jobSchema);
