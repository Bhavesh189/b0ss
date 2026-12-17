export function createChatsApi(http) {
  return {
    list: ({ cursor, limit } = {}) => http.get('/chats', { query: { cursor, limit } }),
    get: (chatId) => http.get(`/chats/${chatId}`),
    create: ({ title } = {}) => http.post('/chats', { title }),
    rename: (chatId, title) => http.patch(`/chats/${chatId}`, { title }),
    remove: (chatId) => http.delete(`/chats/${chatId}`),

    listMessages: (chatId, { cursor, limit } = {}) =>
      http.get(`/chats/${chatId}/messages`, { query: { cursor, limit } }),

    // Streams events: user_message, status, tool, approval, delta, done, error (see docs/API_CONTRACT.md).
    // Hunts run on the server: aborting this stream only detaches; use cancel() to stop the work.
    // `replyToId`: the message this one replies to (the server builds the quote itself).
    // `nonStop` tri-state: true/false only when the user touched the
    // toggle (explicit off always wins); omitted = server may default
    // ON for a hunt command ("hack kar de"). `huntOptions` carries caps.
    sendMessage: (chatId, { content, attachmentIds = [], editOf, replyToId, nonStop, huntOptions }, { onEvent, signal }) =>
      http.stream(`/chats/${chatId}/messages`, {
        body: {
          content, attachmentIds, editOf, replyToId,
          ...(typeof nonStop === 'boolean' ? { nonStop } : {}),
          ...(huntOptions ? { huntOptions } : {}),
        },
        onEvent,
        signal,
      }),

    // This hunt's spend so far (tokens + $), from the provider's usage events
    spend: (chatId) => http.get(`/chats/${chatId}/spend`),

    // What this hunt may test: the hunt's program + linked programs + owned
    // assets, and what is out of scope ({ assets, excluded, huntProgram, programs })
    scope: (chatId) => http.get(`/chats/${chatId}/scope`),

    // A message typed while B0SS is still replying: folded into the running turn
    // (the open stream keeps showing the reply). Answers { message, folded }.
    queueMessage: (chatId, { content, attachmentIds = [], replyToId, nonStop, huntOptions }) =>
      http.post(`/chats/${chatId}/inputs`, {
        content, attachmentIds, replyToId,
        ...(typeof nonStop === 'boolean' ? { nonStop } : {}),
        ...(huntOptions ? { huntOptions } : {}),
      }),

    regenerate: (chatId, messageId, { onEvent, signal }) =>
      http.stream(`/chats/${chatId}/messages/${messageId}/regenerate`, { body: {}, onEvent, signal }),

    // Re-attach to a hunt: replays events after `after` (a sequence number), then follows live ones
    events: (chatId, { after = 0 } = {}, { onEvent, signal }) =>
      http.stream(`/chats/${chatId}/events`, { method: 'GET', query: { after }, onEvent, signal }),

    // The avatar panel's step cards, rebuilt by the server from the hunt's event log
    steps: (chatId) => http.get(`/chats/${chatId}/steps`),

    // Explicit Stop: cancels the server-side job behind the current reply
    cancel: (chatId) => http.post(`/chats/${chatId}/cancel`, {}),

    // Supervisor/plan status + hunt controls (Cycle 12)
    supervisor: (chatId) => http.get(`/chats/${chatId}/supervisor`),
    huntLog: (chatId, { limit } = {}) => http.get(`/chats/${chatId}/hunt-log`, { query: { limit } }),
    pause: (chatId) => http.post(`/chats/${chatId}/pause`, {}),
    resume: (chatId) => http.post(`/chats/${chatId}/resume`, {}),
    stop: (chatId) => http.post(`/chats/${chatId}/stop`, {}),
    huntOptions: (chatId, options) => http.patch(`/chats/${chatId}/hunt-options`, options),

    setFeedback: (chatId, messageId, value) =>
      http.put(`/chats/${chatId}/messages/${messageId}/feedback`, { value }),

    // One reaction per side; emoji from REACTIONS in config/app.js, or null to clear
    setReaction: (chatId, messageId, emoji) =>
      http.put(`/chats/${chatId}/messages/${messageId}/reaction`, { emoji }),

    // Message menu -> Delete (only your own messages; 409 while B0SS is replying)
    deleteMessage: (chatId, messageId) => http.delete(`/chats/${chatId}/messages/${messageId}`),

    // Cycle 25 proactive options + recovery (server-derived actions)
    huntAction: (chatId, path, body = {}) => http.post(path, body),
    confirmToken: (chatId, body) => http.post(`/chats/${chatId}/actions/confirm-token`, body),
    recovery: (chatId) => http.get(`/chats/${chatId}/recovery`),
    recoveryAction: (chatId, artefactId, action, body = {}) =>
      http.post(`/chats/${chatId}/recovery/${artefactId}/${action}`, body),
    huntLeads: (chatId) => http.get(`/chats/${chatId}/leads`),
    huntFindings: (chatId, query = {}) => http.get(`/chats/${chatId}/findings`, { query }),
    scopeNext: (chatId) => http.get(`/chats/${chatId}/scope-next`),
    setScopeNext: (chatId, body) => http.put(`/chats/${chatId}/scope-next`, body),

    getSuggestions: async () => (await http.get('/suggestions')).items,
  };
}
