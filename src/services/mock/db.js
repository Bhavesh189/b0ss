/*
  In-memory "database" for demo mode, seeded from fixtures.
  Changes live until the page reloads, except settings, which are kept
  in localStorage so the demo remembers your theme and name.
*/

import { DEFAULT_SETTINGS } from '../../config/app';
import { createChats, createMessages } from './fixtures/chats';
import { createFeed } from './fixtures/feed';
import { createGoals } from './fixtures/goals';
import { createIdeas } from './fixtures/ideas';
import { createFiles } from './fixtures/library';
import { createSpaces } from './fixtures/spaces';
import { user } from './fixtures/user';
import { voices } from './fixtures/voices';

const SETTINGS_KEY = 'b0ss.demo.settings';
const PROFILE_KEY = 'b0ss.demo.profile';

function readStored(key) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? {};
  } catch {
    return {};
  }
}

export function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: the demo just forgets on reload
  }
}

export const db = {
  user: { ...user, ...readStored(PROFILE_KEY) },
  settings: { ...DEFAULT_SETTINGS, voiceId: voices[0].id, ...readStored(SETTINGS_KEY) },
  chats: createChats(),
  messages: createMessages(),
  goals: createGoals(),
  feed: createFeed(),
  ideas: createIdeas(),
  files: createFiles(),
  spaces: createSpaces(),
  voices,
};

export const storageKeys = { settings: SETTINGS_KEY, profile: PROFILE_KEY };

export function sortByNewest(items, field = 'updatedAt') {
  return [...items].sort((a, b) => new Date(b[field]) - new Date(a[field]));
}
