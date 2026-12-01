// Goals, feed, ideas and spaces for demo mode
import { ApiError } from '../http/errors';
import { mockChatsApi } from './chats';
import { clone, delay, mockId, paginate } from './utils';
import { db, sortByNewest } from './db';

const SPACE_ACCENTS = ['#ff7a59', '#7b5cff', '#2f9e6a', '#3b82f6', '#f59e0b'];

export const mockGoalsApi = {
  async list() {
    await delay();
    return clone(db.goals);
  },
  async create({ title, nextStep = '', dueDate = null }) {
    await delay();
    const goal = { id: mockId('goal'), title, nextStep, dueDate, status: 'on-track', progress: 0, createdAt: new Date().toISOString() };
    db.goals.unshift(goal);
    return clone(goal);
  },
  async update(goalId, changes) {
    await delay(150);
    const goal = db.goals.find((item) => item.id === goalId);
    Object.assign(goal, changes);
    return clone(goal);
  },
  async remove(goalId) {
    await delay(150);
    db.goals = db.goals.filter((goal) => goal.id !== goalId);
  },
};

export const mockFeedApi = {
  async list(options) {
    await delay();
    return clone(paginate(sortByNewest(db.feed, 'publishedAt'), options));
  },
};

export const mockIdeasApi = {
  async list() {
    await delay();
    return clone(db.ideas);
  },
  async dismiss(ideaId) {
    await delay(150);
    db.ideas = db.ideas.filter((idea) => idea.id !== ideaId);
  },
  // The server creates a chat for the idea and hands back the opening prompt
  async build(ideaId) {
    const idea = db.ideas.find((item) => item.id === ideaId);
    if (!idea) throw new ApiError({ code: 'not_found', status: 404, message: 'Idea not found' });
    const chat = await mockChatsApi.create({ title: idea.title });
    db.ideas = db.ideas.filter((item) => item.id !== ideaId);
    return { chat, prompt: `Let's build "${idea.title}". ${idea.description}` };
  },
};

export const mockSpacesApi = {
  async list() {
    await delay();
    return clone(db.spaces);
  },
  async create({ name, description }) {
    await delay();
    const space = {
      id: mockId('space'),
      name,
      description,
      accent: SPACE_ACCENTS[db.spaces.length % SPACE_ACCENTS.length],
      url: null,
      createdAt: new Date().toISOString(),
    };
    db.spaces.unshift(space);
    return clone(space);
  },
};
