/*
  In-memory "database" for local development (`npm run dev` without a
  backend). It starts empty, like a brand-new account; VITE_MOCK_SEED=true
  fills it from ./fixtures. Changes live until the page reloads, except
  settings, which are kept in localStorage.
*/

import { DEFAULT_SETTINGS } from '../../config/app';
import { env } from '../../config/env';
import { createArmoryState } from './fixtures/armory';
import { createAccountState } from './fixtures/account';
import { createChats, createMessages } from './fixtures/chats';
import { createFeed } from './fixtures/feed';
import { createGoals } from './fixtures/goals';
import { createFiles } from './fixtures/library';
import { createWarRoom } from './fixtures/warroom';
import { seededUser, user } from './fixtures/user';

const SETTINGS_KEY = 'b0ss.dev.settings';
const PROFILE_KEY = 'b0ss.dev.profile';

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
    // Storage full or blocked: dev data is just forgotten on reload
  }
}

const seed = env.mockSeed;

export const db = {
  user: { ...(seed ? seededUser : user), ...readStored(PROFILE_KEY) },
  settings: { ...DEFAULT_SETTINGS, ...readStored(SETTINGS_KEY) },
  chats: seed ? createChats() : [],
  messages: seed ? createMessages() : {},
  goals: seed ? createGoals() : [],
  feed: seed ? createFeed() : [],
  files: seed ? createFiles() : [],
  warroom: seed ? createWarRoom() : { nodes: [], edges: [], chains: [] },
  armory: createArmoryState({ seed }),
  account: createAccountState({ seed }),
};

export const storageKeys = { settings: SETTINGS_KEY, profile: PROFILE_KEY };

export function sortByNewest(items, field = 'updatedAt') {
  return [...items].sort((a, b) => new Date(b[field]) - new Date(a[field]));
}
