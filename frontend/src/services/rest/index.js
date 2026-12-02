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
import { createGoalsApi } from './goals';
import { createLibraryApi } from './library';
import { createPermissionsApi } from './permissions';
import { createSettingsApi } from './settings';
import { createSpacesApi } from './spaces';
import { createSupportApi } from './support';
import { createVoicesApi } from './voices';
import { createWalletApi } from './wallet';
import { createAdminUsageApi } from './adminUsage';
import { createPlatformApi } from './platform';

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
    call: createCallApi(http, { voiceSocketUrl: env.voiceSocketUrl }),
    goals: createGoalsApi(http),
    feed: createFeedApi(http),
    armory: createArmoryApi(http),
    library: createLibraryApi(http),
    spaces: createSpacesApi(http),
    settings: createSettingsApi(http),
    connectors: createConnectorsApi(http),
    wallet: createWalletApi(http),
    adminUsage: createAdminUsageApi(http),
    platform: createPlatformApi(http),
    permissions: createPermissionsApi(http),
    data: createDataApi(http),
    support: createSupportApi(http),
    voices: createVoicesApi(http),
    ...createAgentApis(http),
  };
}
