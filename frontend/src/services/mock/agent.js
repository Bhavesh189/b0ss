// Agent APIs for the dev mock API. The local mock has no background agent,
// so approvals, jobs and notifications stay empty; schedules and memories
// are simple in-memory lists so their screens can be exercised.
import { ApiError } from '../http/errors';
import { clone, delay, mockId } from './utils';

const store = { schedules: [], memories: [], messages: [] };

const notFound = () => {
  throw new ApiError({ code: 'not_found', status: 404, message: 'Not found' });
};

export const mockAgentApis = {
  vault: { requests: async () => ({ items: [] }), fulfil: notFound },
  approvals: {
    list: async () => ({ items: [] }),
    approve: notFound,
    deny: notFound,
  },
  jobs: { list: async () => ({ items: [] }) },
  schedules: {
    async list() {
      await delay(120);
      return { items: clone(store.schedules) };
    },
    async create({ title, prompt, cron, timezone, enabled = true }) {
      await delay(200);
      const schedule = { id: mockId('sch'), title, prompt, cron, timezone, enabled, nextRunAt: null, lastRunAt: null, createdAt: new Date().toISOString() };
      store.schedules.unshift(schedule);
      return clone(schedule);
    },
    async update(scheduleId, changes) {
      await delay(120);
      const schedule = store.schedules.find((item) => item.id === scheduleId) ?? notFound();
      Object.assign(schedule, changes);
      return clone(schedule);
    },
    async remove(scheduleId) {
      await delay(120);
      store.schedules = store.schedules.filter((item) => item.id !== scheduleId);
    },
  },
  scheduledMessages: {
    list: async () => ({ items: clone(store.messages) }),
    async create({ content, at, chatId = null, timezone }) {
      await delay(150);
      const item = { id: mockId('msg'), kind: 'message', title: content.slice(0, 80), prompt: content, chatId, timezone, status: 'active', nextRunAt: new Date(at).toISOString() };
      store.messages.unshift(item);
      return clone(item);
    },
    async cancel(id) {
      store.messages = store.messages.filter((item) => item.id !== id);
    },
  },
  notifications: {
    list: async () => ({ items: [], nextCursor: null, unreadCount: 0 }),
    markRead: async () => {},
    markAllRead: async () => {},
  },
  memories: {
    async list() {
      await delay(120);
      return { items: clone(store.memories), nextCursor: null };
    },
    async update(memoryId, { content }) {
      const memory = store.memories.find((item) => item.id === memoryId) ?? notFound();
      memory.content = content;
      memory.updatedAt = new Date().toISOString();
      return clone(memory);
    },
    async remove(memoryId) {
      store.memories = store.memories.filter((item) => item.id !== memoryId);
    },
  },
};
