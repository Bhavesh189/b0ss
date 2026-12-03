// Account, connectors, wallet, permissions, data and support for the dev mock API
import { CONNECTOR_CATALOG } from '../catalog';
import { ApiError } from '../http/errors';
import { clone, daysAgo, delay, mockId, paginate } from './utils';
import { db } from './db';

const usageFromDb = () => ({
  period: { start: daysAgo(new Date().getDate() - 1), end: null },
  hunts: { used: db.chats.length, limit: 100 },
  messages: { used: Object.values(db.messages).flat().length, limit: 2000 },
  credits: { used: db.account.transactions.filter((item) => item.credits < 0).reduce((sum, item) => sum - item.credits, 0), balance: db.account.wallet.credits },
  storage: { usedBytes: db.files.reduce((sum, file) => sum + file.size, 0), limitBytes: 5 * 1024 ** 3 },
});

export const mockAccountApi = {
  async uploadAvatar() {
    await delay(400);
    return clone(db.user);
  },
  async changePassword({ currentPassword, newPassword }) {
    await delay(400);
    if (!currentPassword) throw new ApiError({ code: 'validation', status: 400, message: 'Enter your current password' });
    if (String(newPassword).length < 10) throw new ApiError({ code: 'validation', status: 400, message: 'Use at least 10 characters' });
    return null;
  },
  async listSessions() {
    await delay(150);
    return clone(db.account.sessions);
  },
  async revokeSession(sessionId) {
    await delay(150);
    db.account.sessions = db.account.sessions.filter((session) => session.id !== sessionId || session.current);
  },
  async revokeOtherSessions() {
    await delay(200);
    db.account.sessions = db.account.sessions.filter((session) => session.current);
  },
  async getUsage() {
    await delay(150);
    return clone(usageFromDb());
  },
};

export const mockConnectorsApi = {
  async list() {
    await delay();
    return clone(
      CONNECTOR_CATALOG.map((item) => {
        const armoryLink = item.kind === 'armory' ? db.armory.connections[item.id] : null;
        const connection = armoryLink ?? db.account.connections[item.id];
        return {
          ...item,
          status: connection ? 'connected' : 'disconnected',
          account: armoryLink?.account?.handle ?? connection?.account ?? null,
          connectedAt: connection?.connectedAt ?? null,
        };
      }),
    );
  },
  async connect(connectorId) {
    await delay(500);
    const item = CONNECTOR_CATALOG.find((entry) => entry.id === connectorId);
    if (!item || item.availability !== 'available' || item.kind !== 'oauth') {
      throw new ApiError({ code: 'not_available', status: 409, message: 'This connector is not available yet' });
    }
    // A real server answers with the provider's consent screen; locally we connect straight away
    db.account.connections[connectorId] = { account: 'you', connectedAt: new Date().toISOString() };
    return { ...item, status: 'connected', account: 'you', connectedAt: db.account.connections[connectorId].connectedAt };
  },
  async disconnect(connectorId) {
    await delay(200);
    delete db.account.connections[connectorId];
  },
};

export const mockWalletApi = {
  async get() {
    await delay(150);
    return clone(db.account.wallet);
  },
  async createTopup() {
    await delay(400);
    // Mirrors the server when no payment gateway is configured. Never pretends a payment worked.
    throw new ApiError({ code: 'payments_unavailable', status: 503, message: 'Payments are not available yet.' });
  },
  async submitPayment() {
    await delay(200);
    throw new ApiError({ code: 'payments_unavailable', status: 503, message: 'Payments are not available yet.' });
  },
  async getTopup() {
    await delay(100);
    throw new ApiError({ code: 'not_found', status: 404, message: 'Purchase not found' });
  },
  async listTransactions(options) {
    await delay(150);
    return clone(paginate(db.account.transactions, options));
  },
};

export const mockPermissionsApi = {
  async get() {
    await delay(150);
    return clone({ toggles: db.account.permissions, grants: db.account.grants });
  },
  async update(changes) {
    await delay(120);
    db.account.permissions = { ...db.account.permissions, ...changes };
    return clone({ toggles: db.account.permissions, grants: db.account.grants });
  },
  async revokeGrant(grantId) {
    await delay(150);
    db.account.grants = db.account.grants.filter((grant) => grant.id !== grantId);
  },
};

export const mockDataApi = {
  async requestExport() {
    await delay(600);
    const payload = { exportedAt: new Date().toISOString(), user: db.user, settings: db.settings, chats: db.chats, messages: db.messages, goals: db.goals };
    const downloadUrl = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    return { exportId: mockId('exp'), status: 'ready', downloadUrl };
  },
  async getExport(exportId) {
    await delay(100);
    return { exportId, status: 'ready', downloadUrl: null };
  },
  async importMemory(file) {
    await delay(500);
    return { imported: file ? 1 : 0 };
  },
  async reset(confirmation) {
    await delay(500);
    if (confirmation !== 'RESET B0SS') throw new ApiError({ code: 'validation', status: 400, message: 'Type RESET B0SS to confirm' });
    Object.assign(db, { chats: [], messages: {}, goals: [], feed: [], files: [], warroom: { nodes: [], edges: [], chains: [] } });
    db.armory.connections = {};
    db.armory.programs = [];
    db.armory.reports = [];
    db.account.connections = {};
    db.account.grants = [];
  },
};

export const mockSupportApi = {
  async sendFeedback() {
    await delay(300);
    return { id: mockId('fb') };
  },
  async reportIssue() {
    await delay(300);
    return { id: mockId('iss') };
  },
};
