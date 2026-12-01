import { mockAuthApi } from './auth';
import { mockCallApi } from './call';
import { mockChatsApi } from './chats';
import { mockFeedApi, mockGoalsApi, mockIdeasApi, mockSpacesApi } from './content';
import { mockLibraryApi } from './library';
import { mockSettingsApi } from './settings';

// Same shape as createRestApi() in ../rest/index.js
export function createMockApi() {
  return {
    auth: mockAuthApi,
    chats: mockChatsApi,
    call: mockCallApi,
    goals: mockGoalsApi,
    feed: mockFeedApi,
    ideas: mockIdeasApi,
    library: mockLibraryApi,
    spaces: mockSpacesApi,
    settings: mockSettingsApi,
  };
}
