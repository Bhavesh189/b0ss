/**
 * Metering and platform-autopilot models.
 *
 * UsageEvent    one row per AI call (who, which model, tokens, estimated USD).
 *               Metadata only: never prompt or reply text. Kept 400 days.
 * UsageCounter  running totals the budget checks read in O(1):
 *               per user per day ("d:2026-12-02"), per user per month ("m:2026-12"),
 *               and platform-wide per month (userId null).
 * PlatformSubmission  a report B0SS drafted for HackerOne/Bugcrowd and what
 *               happened to it (approval, submission, triage activity, reply drafts).
 */
import { mongoose, Schema } from '../mongo.js';

const usageEventSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, default: null },
    chatId: { type: String, default: null },
    jobId: { type: String, default: null },
    route: { type: String, default: 'direct' }, // relay (laptop key) | direct (this server's key)
    kind: { type: String, default: 'chat' }, // turn | subagent | voice | memory | title | summary | other
    // Cycle 12 spend-by-role: planner | manager | workers | verify | other.
    // Null on legacy rows (derived from kind/job at read time, counted once).
    role: { type: String, default: null },
    model: { type: String, default: '' },
    promptTokens: { type: Number, default: 0 },
    completionTokens: { type: Number, default: 0 }, // includes reasoning tokens
    // Part of promptTokens served from the provider's prompt cache (cheaper rate).
    cachedTokens: { type: Number, default: 0 },
    // Part of completionTokens the model spent thinking (reported, never guessed).
    reasoningTokens: { type: Number, default: 0 },
    tokens: { type: Number, default: 0 },
    costUsd: { type: Number, default: 0 },
    // False when the provider sent no usage: tokens and cost are 0 and the
    // Admin view shows "usage not reported" instead of a guess.
    usageReported: { type: Boolean, default: true },
    // Rough size used only to charge the user's balance when usage was missing.
    estimatedTokens: { type: Number, default: 0 },
    // USD per 1M tokens at the time of the call, so old rows keep their real price.
    price: { type: new Schema({ input: Number, cachedInput: Number, output: Number, known: Boolean }, { _id: false }), default: null },
    // Tokens taken from the free allowance vs the purchased balance.
    freeTokens: { type: Number, default: 0 },
    paidTokens: { type: Number, default: 0 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
usageEventSchema.index({ userId: 1, createdAt: -1 });
usageEventSchema.index({ createdAt: -1 });
usageEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 400 * 24 * 3600 });
export const UsageEvent = mongoose.models.UsageEvent || mongoose.model('UsageEvent', usageEventSchema);

const usageCounterSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, default: null },
    period: { type: String, required: true }, // d:YYYY-MM-DD | m:YYYY-MM | all
    tokens: { type: Number, default: 0 },
    freeTokens: { type: Number, default: 0 },
    costUsd: { type: Number, default: 0 },
    calls: { type: Number, default: 0 },
  },
  { timestamps: true },
);
usageCounterSchema.index({ userId: 1, period: 1 }, { unique: true });
export const UsageCounter = mongoose.models.UsageCounter || mongoose.model('UsageCounter', usageCounterSchema);

const activitySchema = new Schema(
  {
    platformActivityId: String,
    type: String,
    message: String,
    fromProgram: Boolean,
    at: Date,
  },
  { _id: false },
);

const submissionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    chatId: { type: String, default: null },
    platform: { type: String, enum: ['hackerone', 'bugcrowd'], required: true },
    programId: { type: Schema.Types.ObjectId, default: null }, // ArmoryProgram
    programHandle: { type: String, default: '' }, // H1 team handle / Bugcrowd engagement id
    programName: { type: String, default: '' },
    title: { type: String, required: true, maxlength: 250 },
    severity: { type: String, enum: ['none', 'low', 'medium', 'high', 'critical'], default: 'none' },
    cvssVector: { type: String, default: '' },
    weaknessId: { type: String, default: null },
    scopeId: { type: String, default: null },
    asset: { type: String, default: '' },
    // Link to the verify_finding record this report is about (Cycle 3):
    // the approval card re-derives its verification class from the hunt's
    // findings.json, so a not-blind-verified report is labelled as such.
    findingId: { type: String, default: null },
    findingFingerprint: { type: String, default: null },
    body: { type: String, required: true, maxlength: 60000 }, // steps to reproduce + PoC description
    impact: { type: String, default: '', maxlength: 20000 },
    // draft -> awaiting_approval -> submitting -> submitted | draft_on_platform | failed | denied
    status: { type: String, default: 'draft' },
    approvalId: { type: String, default: null },
    platformReportId: { type: String, default: null },
    platformUrl: { type: String, default: null },
    platformState: { type: String, default: null },
    error: { type: String, default: null },
    activities: { type: [activitySchema], default: [] },
    lastCheckedAt: { type: Date, default: null },
    // Public disclosure (Feed): set only after the platform confirms it.
    disclosedAt: { type: Date, default: null },
    publicUrl: { type: String, default: null },
    disclosureCheckedAt: { type: Date, default: null },
    feedOptOut: { type: Boolean, default: false },
    // Replies B0SS drafted for triage messages. Neither platform's hacker API can post comments,
    // so the user sends them on the platform (B0SS copies the text and opens the report).
    replyDrafts: {
      type: [new Schema({ id: String, inReplyTo: String, text: String, status: { type: String, default: 'draft' }, createdAt: Date }, { _id: false })],
      default: [],
    },
  },
  { timestamps: true },
);
submissionSchema.index({ userId: 1, updatedAt: -1 });
submissionSchema.index({ status: 1, lastCheckedAt: 1 });
export const PlatformSubmission = mongoose.models.PlatformSubmission || mongoose.model('PlatformSubmission', submissionSchema);
