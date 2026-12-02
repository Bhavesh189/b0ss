/*
  The server-side agent's moving parts: approvals it is waiting on, jobs it
  is running, scheduled hunts, notifications and long-term memory.
  Contract: docs/API_CONTRACT.md#agent
*/
export function createAgentApis(http) {
  return {
    approvals: {
      list: ({ status = 'pending', chatId } = {}) => http.get('/approvals', { query: { status, chatId } }),
      approve: (approvalId) => http.post(`/approvals/${approvalId}/approve`, {}),
      deny: (approvalId, { reason } = {}) => http.post(`/approvals/${approvalId}/deny`, { reason }),
    },
    // Secure Vault: the user fills a card the agent asked for; values go once, never come back
    vault: {
      requests: () => http.get('/vault/requests'),
      fulfil: (vaultId, values) => http.post(`/vault/requests/${vaultId}/fulfil`, { values }),
    },
    jobs: {
      list: ({ chatId, status } = {}) => http.get('/jobs', { query: { chatId, status } }),
    },
    schedules: {
      list: () => http.get('/schedules'),
      create: (schedule) => http.post('/schedules', schedule),
      update: (scheduleId, changes) => http.patch(`/schedules/${scheduleId}`, changes),
      remove: (scheduleId) => http.delete(`/schedules/${scheduleId}`),
    },
    notifications: {
      list: ({ cursor, limit } = {}) => http.get('/notifications', { query: { cursor, limit } }),
      markRead: (ids) => http.post('/notifications/read', { ids }),
      markAllRead: () => http.post('/notifications/read', { all: true }),
    },
    memories: {
      list: ({ query, cursor, limit } = {}) => http.get('/memories', { query: { q: query, cursor, limit } }),
      update: (memoryId, { content }) => http.patch(`/memories/${memoryId}`, { content }),
      remove: (memoryId) => http.delete(`/memories/${memoryId}`),
    },
  };
}
