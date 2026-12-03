// Armory (linked bug bounty platforms) for the dev mock API
import { ApiError } from '../http/errors';
import { PLATFORM_CATALOG } from '../catalog';
import { clone, delay, paginate } from './utils';
import { db, sortByNewest } from './db';

function toPlatform(meta) {
  const connection = db.armory.connections[meta.id];
  const programs = db.armory.programs.filter((program) => program.platform === meta.id);
  const reports = db.armory.reports.filter((report) => report.platform === meta.id);
  return {
    ...meta,
    status: connection ? 'connected' : 'disconnected',
    account: connection?.account ?? null,
    maskedKey: connection?.maskedKey ?? null,
    connectedAt: connection?.connectedAt ?? null,
    lastSyncedAt: connection?.lastSyncedAt ?? null,
    lastError: null,
    counts: connection ? { programs: programs.length, reports: reports.length } : null,
    ...(meta.id === 'bugcrowd' && { login: { supported: true, saved: Boolean(db.armory.logins?.[meta.id]), username: db.armory.logins?.[meta.id] ?? null, agentLogin: 'coming_soon' } }),
  };
}

function findPlatform(platformId) {
  const meta = PLATFORM_CATALOG.find((item) => item.id === platformId);
  if (!meta) throw new ApiError({ code: 'not_found', status: 404, message: 'Unknown platform' });
  if (meta.availability !== 'available') throw new ApiError({ code: 'not_available', status: 409, message: 'This platform is not available yet' });
  return meta;
}

const withoutScope = ({ scopes, ...program }) => program;

export const mockArmoryApi = {
  async listPlatforms() {
    await delay();
    return clone(PLATFORM_CATALOG.map(toPlatform));
  },

  async connect(platformId, credentials = {}) {
    const meta = findPlatform(platformId);
    await delay(700);
    const missing = meta.credentialFields.filter((field) => !String(credentials[field.key] ?? '').trim());
    if (missing.length) {
      throw new ApiError({ code: 'validation', status: 400, message: `${missing[0].label} is required` });
    }
    // Lets you try the rejected-token path locally: any token starting with "bad" is refused
    if (String(credentials.token).startsWith('bad')) {
      throw new ApiError({ code: 'platform_unauthorized', status: 422, message: `${meta.name} rejected these credentials. Check the token and try again.` });
    }
    // The real server verifies the credentials against the platform, encrypts them and drops them from memory
    db.armory.connections[platformId] = {
      account: { handle: credentials.username?.trim() || null },
      // Only a masked hint is kept; the token itself is never stored or returned
      maskedKey: `••••${String(credentials.token).trim().slice(-4)}`,
      connectedAt: new Date().toISOString(),
      lastSyncedAt: new Date().toISOString(),
    };
    return clone(toPlatform(meta));
  },

  async disconnect(platformId) {
    findPlatform(platformId);
    await delay(300);
    delete db.armory.connections[platformId];
    db.armory.programs = db.armory.programs.filter((program) => program.platform !== platformId);
    db.armory.reports = db.armory.reports.filter((report) => report.platform !== platformId);
  },

  async saveLogin(platformId, { username, password } = {}) {
    findPlatform(platformId);
    await delay(400);
    if (!String(username ?? '').trim() || !password) throw new ApiError({ code: 'validation', status: 400, message: 'Username and password are required' });
    db.armory.logins = { ...(db.armory.logins ?? {}), [platformId]: `${String(username).slice(0, 2)}••••` };
    return { saved: true };
  },

  async deleteLogin(platformId) {
    await delay(200);
    if (db.armory.logins) delete db.armory.logins[platformId];
  },

  async test(platformId) {
    const meta = findPlatform(platformId);
    const connection = db.armory.connections[platformId];
    if (!connection) throw new ApiError({ code: 'not_connected', status: 409, message: 'Link this platform first' });
    await delay(700);
    connection.lastSyncedAt = new Date().toISOString();
    return clone(toPlatform(meta));
  },

  async listPrograms({ platform, ...options } = {}) {
    await delay();
    const items = db.armory.programs.filter((program) => !platform || program.platform === platform).map(withoutScope);
    return clone(paginate(sortByNewest(items), options));
  },

  async getProgram(programId) {
    await delay(200);
    const program = db.armory.programs.find((item) => item.id === programId);
    if (!program) throw new ApiError({ code: 'not_found', status: 404, message: 'Program not found' });
    return clone(program);
  },

  async listReports({ platform, ...options } = {}) {
    await delay();
    const items = db.armory.reports.filter((report) => !platform || report.platform === platform);
    return clone(paginate(sortByNewest(items), options));
  },

  async getReport(reportId) {
    await delay(200);
    const report = db.armory.reports.find((item) => item.id === reportId);
    if (!report) throw new ApiError({ code: 'not_found', status: 404, message: 'Report not found' });
    return clone(report);
  },
};
