// Goals, Feed and War Room for the dev mock API
import { ApiError } from '../http/errors';
import { clone, delay, mockId } from './utils';
import { db, sortByNewest } from './db';

export const mockGoalsApi = {
  async list({ status } = {}) {
    await delay();
    return clone(db.goals.filter((g) => !status || g.status === status));
  },
  async create({ title, nextStep = '', dueDate = null, target = '', reason = '' }) {
    await delay();
    const now = new Date().toISOString();
    const goal = { id: mockId('goal'), title, nextStep, target, reason, dueDate, status: 'open', progress: 0, createdBy: { kind: 'user', label: 'You' }, createdAt: now, updatedAt: now };
    db.goals.unshift(goal);
    return clone(goal);
  },
  async update(goalId, changes) {
    await delay(150);
    const goal = db.goals.find((item) => item.id === goalId);
    Object.assign(goal, changes, { updatedAt: new Date().toISOString() });
    return clone(goal);
  },
  pause(goalId) {
    return this.update(goalId, { status: 'paused' });
  },
  resume(goalId) {
    return this.update(goalId, { status: 'open' });
  },
  async remove(goalId) {
    await delay(150);
    db.goals = db.goals.filter((goal) => goal.id !== goalId);
  },
};

export const mockFeedApi = {
  async list() {
    await delay();
    const visible = sortByNewest(db.feed.filter((i) => !i.optedOut && !i.hiddenByAdmin), 'disclosedAt');
    return clone({ items: visible, nextCursor: null, mine: db.feed.filter((i) => i.mine), awaitingDisclosure: 0 });
  },
  async setOptOut(itemId, optedOut) {
    await delay(150);
    const item = db.feed.find((i) => i.id === itemId);
    item.optedOut = optedOut;
    return clone(item);
  },
  async verifyBugcrowd() {
    await delay();
    throw new Error('Not available in local preview');
  },
  async adminList() {
    return clone({ items: db.feed });
  },
  async adminSetHidden(itemId, hidden) {
    const item = db.feed.find((i) => i.id === itemId);
    item.hiddenByAdmin = hidden;
    return clone(item);
  },
};

const SEV = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

export const mockWarRoomApi = {
  async graph({ target } = {}) {
    await delay();
    const { nodes, edges, chains } = db.warroom;
    const targets = {};
    for (const n of nodes) {
      const t = (targets[n.target] ??= { target: n.target, assets: 0, findings: 0, worst: null, updatedAt: n.updatedAt });
      if (n.type === 'finding') {
        t.findings += 1;
        if (!t.worst || SEV[n.severity] > SEV[t.worst]) t.worst = n.severity;
      } else t.assets += 1;
    }
    const picked = target ? nodes.filter((n) => n.target === target) : nodes;
    const ids = new Set(picked.map((n) => n.id));
    return clone({ targets: Object.values(targets), nodes: picked, edges: edges.filter((e) => ids.has(e.from) && ids.has(e.to)), chains: chains.filter((c) => c.steps.some((s) => ids.has(s))) });
  },
  async timeline() {
    await delay();
    return [];
  },
  async plan() {
    await delay();
    return null;
  },
  async setChainStatus(chainId, status) {
    const c = db.warroom.chains.find((x) => x.id === chainId);
    c.status = status;
    return clone(c);
  },
  async removeNode(nodeId) {
    db.warroom.nodes = db.warroom.nodes.filter((n) => n.id !== nodeId);
    db.warroom.edges = db.warroom.edges.filter((e) => e.from !== nodeId && e.to !== nodeId);
    db.warroom.chains = db.warroom.chains.filter((c) => !c.steps.includes(nodeId));
  },
};

export const mockFindingsApi = {
  async list({ severity, target, chatId } = {}) {
    await delay();
    let items = db.warroom.nodes.filter((n) => n.type === 'finding');
    if (severity) items = items.filter((n) => (n.severity ?? 'info') === severity);
    if (target) items = items.filter((n) => n.target === target);
    if (chatId) items = items.filter((n) => n.chatId === chatId);
    items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return clone({ items, nextCursor: null });
  },
  async authzMatrix() {
    await delay();
    return clone({ summary: { resources: 0, cells: 0, allowed: 0, denied: 0, leak: 0, suspected: 0, unknown: 0, stale: 0, closed: 0, next: [] }, actors: [], rows: [] });
  },
  // No live backend in mock mode, so there is nothing to score with.
  async cvss() {
    await delay();
    throw new ApiError({ code: 'not_live', status: 503, message: 'CVSS scoring needs the live backend.' });
  },
};

// Onboarding: derived from the same in-memory db as everything else in dev,
// so a seeded account shows the steps its data already covers.
let onboardingDismissed = false;

export const mockOnboardingApi = {
  async get() {
    await delay();
    const steps = [
      { id: 'account', done: !db.user.isGuest },
      { id: 'platform', done: Object.keys(db.armory.connections).length > 0 },
      { id: 'hunt', done: db.chats.length > 0 },
      { id: 'finding', done: db.warroom.nodes.some((n) => n.type === 'finding') },
      { id: 'wallet', done: (db.account.wallet?.credits ?? 0) > 0 },
    ];
    return { dismissed: onboardingDismissed, steps, doneCount: steps.filter((s) => s.done).length, total: steps.length };
  },
  async dismiss(dismissed) {
    await delay();
    onboardingDismissed = dismissed === true;
    return this.get();
  },
};
