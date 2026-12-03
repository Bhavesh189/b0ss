/**
 * Account-level models: users, sessions, settings and permissions.
 */
import { mongoose, Schema, publicJson } from '../mongo.js';
import { SETTINGS_DEFAULTS, PERMISSION_DEFAULTS } from '../../config/limits.js';

const userSchema = new Schema(
  {
    name: { type: String, required: true, maxlength: 60, trim: true },
    // Guests get a placeholder on the reserved `.invalid` domain (see GUEST_EMAIL_DOMAIN):
    // every account keeps exactly one unique email (no sparse/partial index juggling),
    // the address can never receive mail, and is never shown — toUser() returns email: null for guests.
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    // Null for guests and for people who only ever signed in with Google.
    passwordHash: { type: String, default: null },
    isGuest: { type: Boolean, default: false },
    // SHA-256 of the browser's device id: one guest account per device. Cleared on upgrade.
    guestDeviceHash: { type: String, default: undefined },
    // SHA-256 of the IP that created the guest, only to cap new guests per IP per day.
    guestIpHash: { type: String, default: undefined },
    // Google account id (`sub` claim) once linked through Sign in with Google.
    googleSub: { type: String, default: undefined },
    // Google email captured when Google is linked to an email/password account.
    googleEmail: { type: String, default: undefined, lowercase: true, trim: true },
    // Google profile photo URL (the ID token picture claim), refreshed on every Google sign-in.
    googlePictureUrl: { type: String, default: undefined, maxlength: 1000 },
    // Messages sent while no Google account was linked (see services/messageGate.js).
    // Lives on the account, not in per-user storage, so it survives data wipes and new chats.
    freeMessagesUsed: { type: Number, default: 0, min: 0 },
    // SHA-256 of the IP that created the account (every kind). Caps signups per IP and
    // backs the one-free-message-per-network rule. Never shown, never the raw IP.
    signupIpHash: { type: String, default: undefined },
    // SHA-256 of the browser device id (x-b0ss-device header) the account was
    // created from; for guests this is the guestDeviceHash. Backs the
    // many-accounts-from-one-device rule (services/abuse.js). Never shown.
    createdDeviceHash: { type: String, default: undefined },
    // Account blocked: auto (too many accounts from one device) or by an admin.
    // A blocked account can still sign in, so it sees the notice and can reach
    // Support — but it cannot send messages until an admin unblocks it.
    blockedAt: { type: Date, default: null },
    blockedReason: { type: String, enum: ['device_abuse', 'admin', null], default: null },
    blockedBy: { type: String, default: null }, // 'auto' or the admin's email
    // Last language detected locally from the user's own messages (no AI). Used for
    // the predefined recharge message; see config/rechargeMessages.js.
    language: { type: String, default: null, maxlength: 16 },
    // Set by the first successful wallet top-up (picks the "balance used" wording).
    rechargedAt: { type: Date, default: null },
    avatarKey: { type: String, default: null }, // storage path of the uploaded avatar
    // Admin analytics counters (kept here so they outlive the activity-log retention).
    loginCount: { type: Number, default: 0 },
    messageCount: { type: Number, default: 0 },
    huntCount: { type: Number, default: 0 },
    lastLoginAt: { type: Date, default: null },
    lastActiveAt: { type: Date, default: null },
    // Wallet, cached here and only changed by verified payment webhooks and metered usage.
    credits: { type: Number, default: 0 },
    balanceMinor: { type: Number, default: 0 },
  },
  { timestamps: true, toJSON: publicJson(['passwordHash', 'guestDeviceHash', 'guestIpHash', 'signupIpHash', 'googleSub', 'googleEmail', 'freeMessagesUsed', 'loginCount', 'messageCount', 'huntCount', 'lastLoginAt', 'lastActiveAt']) },
);
// Sparse: only documents that have the field take part, so many users can lack it.
userSchema.index({ guestDeviceHash: 1 }, { unique: true, sparse: true });
userSchema.index({ googleSub: 1 }, { unique: true, sparse: true });
userSchema.index({ guestIpHash: 1, createdAt: -1 }, { sparse: true });
userSchema.index({ signupIpHash: 1, createdAt: -1 }, { sparse: true });
userSchema.index({ createdDeviceHash: 1, createdAt: -1 }, { sparse: true });
userSchema.index({ blockedAt: 1 }, { sparse: true });
export const GUEST_EMAIL_DOMAIN = 'guest.b0ss.invalid';
export const User = mongoose.models.User || mongoose.model('User', userSchema);

/**
 * One row per free message ever given, keyed by "device:<hash>" or "ip:<hash>".
 * The unique key is what stops a second account on the same device or network
 * from getting another free message. Kept forever on purpose (tiny rows).
 */
const freeClaimSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    userId: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true },
);
export const FreeMessageClaim = mongoose.models.FreeMessageClaim || mongoose.model('FreeMessageClaim', freeClaimSchema);

/**
 * One session per sign-in. The access JWT carries the session id (`sid`) so a
 * session can be revoked instantly. Refresh tokens rotate: each use issues a new
 * one, and presenting an already-used token revokes the whole session (theft signal).
 */
const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    device: { type: String, default: 'Unknown device' },
    location: { type: String, default: null },
    refreshHash: { type: String, default: null },
    previousRefreshHashes: { type: [String], default: [] },
    lastActiveAt: { type: Date, default: Date.now },
    revokedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, toJSON: publicJson(['refreshHash', 'previousRefreshHashes']) },
);
sessionSchema.index({ userId: 1, lastActiveAt: -1 });
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const Session = mongoose.models.Session || mongoose.model('Session', sessionSchema);

const settingsSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, unique: true },
    values: { type: Schema.Types.Mixed, default: () => ({ ...SETTINGS_DEFAULTS }) },
    // Free-form profile the agent learns and the user can see (tone, focus areas…).
    profile: { type: Schema.Types.Mixed, default: () => ({}) },
  },
  { timestamps: true, minimize: false },
);
export const Settings = mongoose.models.Settings || mongoose.model('Settings', settingsSchema);

const permissionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, unique: true },
    toggles: { type: Schema.Types.Mixed, default: () => ({ ...PERMISSION_DEFAULTS }) },
  },
  { timestamps: true, minimize: false },
);
export const Permission = mongoose.models.Permission || mongoose.model('Permission', permissionSchema);

const grantSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    label: { type: String, required: true },
    connectorId: { type: String, default: null },
    grantedAt: { type: Date, default: Date.now },
  },
  { toJSON: publicJson(['userId']) },
);
export const PermissionGrant = mongoose.models.PermissionGrant || mongoose.model('PermissionGrant', grantSchema);
