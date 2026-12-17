import { ApiError } from '../http/errors';
import { mockAccountApi, mockConnectorsApi, mockDataApi, mockPermissionsApi, mockSupportApi, mockWalletApi } from './account';
import { mockAgentApis } from './agent';
import { mockAuthApi } from './auth';
import { mockArmoryApi } from './armory';
import { mockCallApi } from './call';
import { mockChatsApi } from './chats';
import { mockFeedApi, mockFindingsApi, mockGoalsApi, mockOnboardingApi, mockWarRoomApi } from './content';
import { mockLibraryApi } from './library';
import { mockSettingsApi } from './settings';

// Same shape as createRestApi() in ../rest/index.js
export function createMockApi() {
  return {
    auth: { ...mockAuthApi, ...mockAccountApi },
    chats: mockChatsApi,
    sync: {
      // No server here: nothing to sync. Stays open until aborted.
      stream: (_, { signal } = {}) => new Promise((resolve) => signal?.addEventListener('abort', resolve)),
    },
    call: mockCallApi,
    goals: mockGoalsApi,
    feed: mockFeedApi,
    armory: mockArmoryApi,
    library: mockLibraryApi,
    warroom: mockWarRoomApi,
    findings: mockFindingsApi,
    onboarding: mockOnboardingApi,
    settings: mockSettingsApi,
    connectors: mockConnectorsApi,
    wallet: mockWalletApi,
    permissions: mockPermissionsApi,
    data: mockDataApi,
    support: mockSupportApi,
    // Nobody calls in local dev (the incoming-call screen is driven by live events)
    rings: {
      list: async () => ({ items: [], push: { publicKey: null } }),
      answer: async (id) => ({ id, status: 'answered' }),
      decline: async (id, { replied = false } = {}) => ({ id, status: replied ? 'replied' : 'declined' }),
      subscribePush: async () => {},
      unsubscribePush: async () => {},
    },
    // No TTS provider in local dev: the UI falls back to the browser's device voices
    voices: {
      list: async () => ({ items: [], ttsAvailable: false }),
      reportDevice: async ({ voices = [] } = {}) => ({ ok: true, count: voices.length }),
      speak: async () => {
        throw new ApiError({ code: 'tts_unavailable', status: 503, message: 'Text to speech is not configured' });
      },
    },
    adminUsage: {
      get: async () => {
        throw new ApiError({ code: 'forbidden', status: 403, message: 'Admins only' });
      },
      exportCsv: async () => {
        throw new ApiError({ code: 'forbidden', status: 403, message: 'Admins only' });
      },
    },
    adminAnalytics: Object.fromEntries(
      ['stats', 'users', 'user', 'activity', 'exportCsv'].map((name) => [
        name,
        async () => {
          throw new ApiError({ code: 'forbidden', status: 403, message: 'Admins only' });
        },
      ]),
    ),
    adminInbox: {
      list: async () => {
        throw new ApiError({ code: 'forbidden', status: 403, message: 'Admins only' });
      },
      update: async () => {
        throw new ApiError({ code: 'forbidden', status: 403, message: 'Admins only' });
      },
    },
    adminPlatform: Object.fromEntries(
      ['get', 'health', 'setMode', 'setLimits', 'grant', 'revoke'].map((name) => [
        name,
        async () => {
          throw new ApiError({ code: 'forbidden', status: 403, message: 'Admins only' });
        },
      ]),
    ),
    adminPayments: Object.fromEntries(
      ['list', 'approve', 'reject'].map((name) => [
        name,
        async () => {
          throw new ApiError({ code: 'forbidden', status: 403, message: 'Admins only' });
        },
      ]),
    ),
    platform: { list: async () => ({ items: [] }), get: async () => null, refresh: async () => null, update: async () => null },
    // Cycle 22/26: local dev has no avatar store — default bot, honest.
    avatar: {
      get: async () => ({ name: 'B0SS', active: null, options: [], generation: { configured: false } }),
      optionsFromDescription: async () => { throw new ApiError({ code: 'not_configured', status: 503, message: 'Avatar generation is not available in local dev' }); },
      regenerate: async () => { throw new ApiError({ code: 'not_configured', status: 503, message: 'Avatar generation is not available in local dev' }); },
      optionsFromUpload: async () => { throw new ApiError({ code: 'not_configured', status: 503, message: 'Avatar upload is not available in local dev' }); },
      pick: async () => { throw new ApiError({ code: 'not_configured', status: 503, message: 'Avatar pick is not available in local dev' }); },
      reset: async () => ({ state: { name: 'B0SS', active: null, options: [] } }),
      imageBlob: async () => { throw new ApiError({ code: 'not_found', status: 404, message: 'No custom avatar in local dev' }); },
    },
    ...mockAgentApis,
  };
}
