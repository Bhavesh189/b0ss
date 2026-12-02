/**
 * Account-level models: users, sessions, settings and permissions.
 */
import { mongoose, Schema, publicJson } from '../mongo.js';
import { SETTINGS_DEFAULTS, PERMISSION_DEFAULTS } from '../../config/limits.js';

const userSchema = new Schema(
  {
    name: { type: String, required: true, maxlength: 60, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    avatarKey: { type: String, default: null }, // storage path of the uploaded avatar
    // Wallet, cached here and only changed by verified payment webhooks and metered usage.
    credits: { type: Number, default: 0 },
    balanceMinor: { type: Number, default: 0 },
  },
  { timestamps: true, toJSON: publicJson(['passwordHash']) },
);
export const User = mongoose.models.User || mongoose.model('User', userSchema);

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
