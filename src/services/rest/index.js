import { env } from '../../config/env';
import { createHttpClient } from '../http/client';
import { tokenStore } from '../http/tokenStore';
import { createAuthApi } from './auth';
import { createCallApi } from './call';
import { createChatsApi } from './chats';
import { createFeedApi } from './feed';
import { createGoalsApi } from './goals';
import { createIdeasApi } from './ideas';
import { createLibraryApi } from './library';
import { createSettingsApi } from './settings';
import { createSpacesApi } from './spaces';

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
    ideas: createIdeasApi(http),
    library: createLibraryApi(http),
    spaces: createSpacesApi(http),
    settings: createSettingsApi(http),
  };
}
