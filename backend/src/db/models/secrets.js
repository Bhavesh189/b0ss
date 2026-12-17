/**
 * Encrypted secrets and the things synced with them:
 *  - Armory: bug bounty platform API tokens + read-only copies of programs and reports
 *  - Vault: secrets the agent asked for during a hunt (logins, API keys for a target)
 *  - Connector OAuth tokens
 *
 * Secret values exist only as AES-256-GCM ciphertext ({ ciphertext, iv, tag, keyVersion }).
 * None of these fields are ever serialised to the client.
 */
import { mongoose, Schema, publicJson } from '../mongo.js';

const encrypted = {
  ciphertext: { type: String, required: true },
  iv: { type: String, required: true },
  tag: { type: String, required: true },
  keyVersion: { type: Number, required: true },
};
const hideSecret = ['ciphertext', 'iv', 'tag', 'keyVersion'];

const armoryCredentialSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    platform: { type: String, required: true },
    ...encrypted,
    maskedKey: { type: String, default: null },
    accountHandle: { type: String, default: null },
    status: { type: String, enum: ['connected', 'error'], default: 'connected' },
    lastError: { type: Schema.Types.Mixed, default: null },
    connectedAt: { type: Date, default: Date.now },
    lastSyncedAt: { type: Date, default: null },
  },
  { timestamps: true, toJSON: publicJson(hideSecret) },
);
armoryCredentialSchema.index({ userId: 1, platform: 1 }, { unique: true });
export const ArmoryCredential =
  mongoose.models.ArmoryCredential || mongoose.model('ArmoryCredential', armoryCredentialSchema);

/**
 * Optional, opt-in platform LOGIN (Bugcrowd username + password, Bhavesh
 * 2026-12-03). Encrypted like every other secret; never sent to the client,
 * never put in a prompt or a log. The API token stays the default way in.
 */
const platformLoginSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    platform: { type: String, required: true },
    ...encrypted,
    maskedUsername: { type: String, default: null },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true, toJSON: publicJson(hideSecret) },
);
platformLoginSchema.index({ userId: 1, platform: 1 }, { unique: true });
export const PlatformLogin = mongoose.models.PlatformLogin || mongoose.model('PlatformLogin', platformLoginSchema);

const scopeSchema = new Schema(
  {
    id: String,
    assetType: String,
    identifier: String,
    inScope: Boolean,
    eligibleForBounty: Boolean,
    maxSeverity: String,
    instruction: String,
    // Deny-rule narrowing (Cycle 13): method/path-scoped out-of-scope.
    methods: { type: [String], default: undefined },
    pathPrefix: String,
  },
  { _id: false },
);

const programSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    platform: { type: String, required: true },
    platformProgramId: { type: String, required: true },
    handle: String,
    name: String,
    url: String,
    state: { type: String, default: 'public' },
    submissionState: { type: String, default: 'open' },
    offersBounties: { type: Boolean, default: false },
    bountyRange: { type: Schema.Types.Mixed, default: null },
    scopes: { type: [scopeSchema], default: [] },
    scopesSyncedAt: { type: Date, default: null },
    policy: { type: String, default: '' }, // program rules text, read by the agent before testing
  },
  { timestamps: true },
);
programSchema.index({ userId: 1, platform: 1, updatedAt: -1 });
programSchema.index({ userId: 1, platform: 1, platformProgramId: 1 }, { unique: true });
export const ArmoryProgram = mongoose.models.ArmoryProgram || mongoose.model('ArmoryProgram', programSchema);

const reportSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    platform: { type: String, required: true },
    platformReportId: { type: String, required: true },
    programId: { type: Schema.Types.ObjectId, default: null },
    programName: { type: String, default: '' },
    title: String,
    state: String,
    severity: { type: String, default: 'none' },
    bounty: { type: Schema.Types.Mixed, default: null },
    url: { type: String, default: null },
    summary: { type: String, default: null },
    submittedAt: Date,
  },
  { timestamps: true },
);
reportSchema.index({ userId: 1, platform: 1, updatedAt: -1 });
reportSchema.index({ userId: 1, platform: 1, platformReportId: 1 }, { unique: true });
export const ArmoryReport = mongoose.models.ArmoryReport || mongoose.model('ArmoryReport', reportSchema);

/**
 * A secret the agent requested through a Secure Vault card. The agent only ever
 * sees `ref` ("vault:<id>"); tools swap the reference for the value at the moment
 * of use, so the secret never enters a prompt, a log or the event stream.
 */
const vaultSecretSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    label: { type: String, required: true },
    // Where the secret may be used, e.g. "app.example.com". Tools refuse other hosts.
    allowedHosts: { type: [String], default: [] },
    fields: { type: [String], default: [] },
    ...encrypted,
    chatId: { type: String, default: null },
  },
  { timestamps: true, toJSON: publicJson(hideSecret) },
);
export const VaultSecret = mongoose.models.VaultSecret || mongoose.model('VaultSecret', vaultSecretSchema);

const connectorTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    connectorId: { type: String, required: true },
    ...encrypted,
    account: { type: String, default: null },
    scopes: { type: [String], default: [] },
    status: { type: String, enum: ['connected', 'error'], default: 'connected' },
    expiresAt: { type: Date, default: null },
    connectedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, toJSON: publicJson(hideSecret) },
);
connectorTokenSchema.index({ userId: 1, connectorId: 1 }, { unique: true });
export const ConnectorToken = mongoose.models.ConnectorToken || mongoose.model('ConnectorToken', connectorTokenSchema);

/** Short-lived OAuth `state` values (CSRF protection for the connect flow). */
const oauthStateSchema = new Schema({
  state: { type: String, required: true, unique: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  connectorId: { type: String, required: true },
  redirectUri: { type: String, required: true },
  expiresAt: { type: Date, required: true },
});
oauthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const OAuthState = mongoose.models.OAuthState || mongoose.model('OAuthState', oauthStateSchema);

/**
 * OAuth token awaiting confirmation by the account that started the flow.
 * The public callback never stores a token directly: an attacker could
 * start a flow on their account and send the consent link to a victim,
 * landing the victim's token in the attacker's account (login CSRF).
 * The token is stored only when the initiating user confirms from their
 * own authenticated session.
 */
const oauthPendingSchema = new Schema({
  pendingId: { type: String, required: true, unique: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  connectorId: { type: String, required: true },
  ...encrypted,
  account: { type: String, default: null },
  tokenExpiresAt: { type: Date, default: null },
  pendingExpiresAt: { type: Date, required: true },
});
oauthPendingSchema.index({ pendingExpiresAt: 1 }, { expireAfterSeconds: 0 });
export const OAuthPending = mongoose.models.OAuthPending || mongoose.model('OAuthPending', oauthPendingSchema);
