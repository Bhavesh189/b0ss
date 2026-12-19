/*
  Pre-launch adapter, used by production builds when VITE_API_BASE_URL is
  empty. The full product shell renders with clean empty states: reads
  return nothing (no sample data), and anything that would need the server
  throws ApiError('not_live'), which the UI shows as a calm "opens soon" note.
  Appearance settings are kept on this device so the shell still feels yours.
*/
import { DEFAULT_PERMISSIONS, DEFAULT_SETTINGS } from '../config/app.js';
import { CONNECTOR_CATALOG, PLATFORM_CATALOG } from './catalog.js';
import { ApiError } from './http/errors.js';
import { sanitizeSettings } from '../context/appearance.js';

const SETTINGS_KEY = 'b0ss.localSettings';

const notLive = () => {
  throw new ApiError({ code: 'not_live', status: 503, message: 'B0SS is getting ready. This opens at launch.' });
};
const emptyPage = async () => ({ items: [], nextCursor: null });
const emptyList = async () => [];

function readLocalSettings() {
  try {
    // Plain localStorage can hold anything (older build, hand edit):
    // only known-good settings values ever come back out.
    return sanitizeSettings(JSON.parse(localStorage.getItem(SETTINGS_KEY)));
  } catch {
    return {};
  }
}

export function createStandbyApi() {
  return {
    auth: {
      getCurrentUser: async () => ({ id: 'guest', name: '', email: '', avatarUrl: null, isGuest: true }),
      signup: notLive,
      login: notLive,
      continueAsGuest: notLive,
      signInWithGoogle: notLive,
      saveGuest: notLive,
      saveGuestWithGoogle: notLive,
      linkGoogle: notLive,
      logout: async () => {},
      updateProfile: notLive,
      uploadAvatar: notLive,
      changePassword: notLive,
      listSessions: emptyList,
      revokeSession: notLive,
      revokeOtherSessions: notLive,
      getUsage: async () => null,
    },
    chats: {
      list: emptyPage,
      get: notLive,
      create: notLive,
      rename: notLive,
      remove: notLive,
      listMessages: emptyPage,
      events: async () => {},
      cancel: async () => {},
      steps: async () => ({ items: [], running: false }),
      sendMessage: notLive,
      queueMessage: notLive,
      regenerate: notLive,
      setFeedback: notLive,
      setReaction: notLive,
      getSuggestions: emptyList,
    },
    call: { connect: notLive },
    sync: {
      // No server here: nothing to sync. Stays open until aborted.
      stream: (_, { signal } = {}) => new Promise((resolve) => signal?.addEventListener('abort', resolve)),
    },
    goals: { list: emptyList, create: notLive, update: notLive, pause: notLive, resume: notLive, remove: notLive },
    feed: { list: async () => ({ items: [], nextCursor: null, mine: [], awaitingDisclosure: 0 }), setOptOut: notLive, verifyBugcrowd: notLive, adminList: async () => ({ items: [] }), adminSetHidden: notLive },
    library: { list: emptyPage, upload: notLive, remove: notLive, getDownloadUrl: notLive, preview: notLive, listWorkspace: async () => ({ path: '', breadcrumbs: [{ name: 'workspace', path: '' }], items: [], total: 0, nextCursor: null }), getWorkspaceDownloadUrl: notLive, previewWorkspace: notLive, getWorkspaceContent: notLive },
    warroom: { graph: async () => ({ targets: [], nodes: [], edges: [], chains: [] }), timeline: emptyList, setChainStatus: notLive, removeNode: notLive },
    findings: { list: emptyPage, cvss: notLive },
    // Pre-launch there is no account to set up yet: an empty checklist.
    onboarding: { get: async () => ({ dismissed: true, steps: [], doneCount: 0, total: 0 }), dismiss: notLive },
    settings: {
      get: async () => ({ ...DEFAULT_SETTINGS, ...readLocalSettings() }),
      async update(changes) {
        const next = { ...readLocalSettings(), ...sanitizeSettings(changes) };
        try {
          localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
        } catch {
          // Ignore: settings just won't survive a reload
        }
        return { ...DEFAULT_SETTINGS, ...next };
      },
    },
    armory: {
      listPlatforms: async () => PLATFORM_CATALOG.map((item) => ({ ...item, status: 'disconnected', account: null, maskedKey: null, connectedAt: null, lastSyncedAt: null, lastError: null, counts: null })),
      connect: notLive,
      test: notLive,
      disconnect: notLive,
      listPrograms: emptyPage,
      getProgram: notLive,
      listReports: emptyPage,
      getReport: notLive,
    },
    connectors: {
      list: async () => CONNECTOR_CATALOG.map((item) => ({ ...item, status: 'disconnected', account: null, connectedAt: null })),
      connect: notLive,
      disconnect: notLive,
    },
    wallet: { get: async () => null, createTopup: notLive, submitPayment: notLive, listTransactions: emptyPage },
    permissions: { get: async () => ({ toggles: { ...DEFAULT_PERMISSIONS }, grants: [] }), update: notLive, revokeGrant: notLive },
    data: { requestExport: notLive, getExport: notLive, importMemory: notLive, reset: notLive },
    support: { sendFeedback: notLive, reportIssue: notLive },
    voices: { list: async () => ({ items: [], ttsAvailable: false }), speak: notLive, reportDevice: async () => ({ ok: true, count: 0 }) },
    approvals: { list: emptyPage, approve: notLive, deny: notLive },
    jobs: { list: emptyPage },
    schedules: { list: emptyPage, create: notLive, update: notLive, remove: notLive },
    scheduledMessages: { list: emptyPage, create: notLive, cancel: notLive },
    notifications: { list: async () => ({ items: [], nextCursor: null, unreadCount: 0 }), markRead: async () => {}, markAllRead: async () => {} },
    memories: { list: emptyPage, update: notLive, remove: notLive },
  };
}
