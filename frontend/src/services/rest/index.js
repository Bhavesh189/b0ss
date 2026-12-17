import { env } from '../../config/env';
import { createHttpClient } from '../http/client';
import { tokenStore } from '../http/tokenStore';
import { createAgentApis } from './agent';
import { createAuthApi } from './auth';
import { createArmoryApi } from './armory';
import { createCallApi } from './call';
import { createChatsApi } from './chats';
import { createConnectorsApi } from './connectors';
import { createDataApi } from './data';
import { createFeedApi } from './feed';
import { createFindingsApi } from './findings';
import { createOnboardingApi } from './onboarding';
import { createGoalsApi } from './goals';
import { createLibraryApi } from './library';
import { createPermissionsApi } from './permissions';
import { createSettingsApi } from './settings';
import { createAvatarApi } from './avatar';
import { createWarRoomApi } from './warroom';
import { createSupportApi } from './support';
import { createVoicesApi } from './voices';
import { createWalletApi } from './wallet';
import { createAdminUsageApi } from './adminUsage';
import { createAdminAnalyticsApi } from './adminAnalytics';
import { createAdminInboxApi } from './adminInbox';
import { createAdminPlatformApi } from './adminPlatform';
import { createAdminPaymentsApi } from './adminPayments';
import { createPlatformApi } from './platform';
import { createRingsApi } from './rings';

export function createRestApi({ onUnauthorized } = {}) {
  const http = createHttpClient({
    baseUrl: env.apiBaseUrl,
    timeoutMs: env.requestTimeoutMs,
    getToken: () => tokenStore.get(),
    onUnauthorized,
  });

  return {
    auth: createAuthApi(http),
    chats: createChatsApi(http),
    // Live sync across devices: one long-lived SSE stream per tab (see services/liveSync.js)
    sync: {
      stream: ({ after } = {}, { onEvent, signal }) =>
        http.stream('/events/stream', { method: 'GET', query: after != null ? { after } : {}, onEvent, signal }),
    },
    call: createCallApi(http, { voiceSocketUrl: env.voiceSocketUrl }),
    goals: createGoalsApi(http),
    feed: createFeedApi(http),
    armory: createArmoryApi(http),
    library: createLibraryApi(http),
    warroom: createWarRoomApi(http),
    findings: createFindingsApi(http),
    onboarding: createOnboardingApi(http),
    settings: createSettingsApi(http),
    avatar: createAvatarApi(http),
    connectors: createConnectorsApi(http),
    wallet: createWalletApi(http),
    adminUsage: createAdminUsageApi(http),
    adminAnalytics: createAdminAnalyticsApi(http),
    adminInbox: createAdminInboxApi(http),
    adminPlatform: createAdminPlatformApi(http),
    adminPayments: createAdminPaymentsApi(http),
    platform: createPlatformApi(http),
    permissions: createPermissionsApi(http),
    data: createDataApi(http),
    support: createSupportApi(http),
    voices: createVoicesApi(http),
    rings: createRingsApi(http),
    ...createAgentApis(http),
  };
}
