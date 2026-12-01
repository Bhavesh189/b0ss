export function createChatsApi(http) {
  return {
    list: ({ cursor, limit } = {}) => http.get('/chats', { query: { cursor, limit } }),
    get: (chatId) => http.get(`/chats/${chatId}`),
    create: ({ title } = {}) => http.post('/chats', { title }),
    rename: (chatId, title) => http.patch(`/chats/${chatId}`, { title }),
    remove: (chatId) => http.delete(`/chats/${chatId}`),

    listMessages: (chatId, { cursor, limit } = {}) =>
      http.get(`/chats/${chatId}/messages`, { query: { cursor, limit } }),

    // Streams events: user_message, delta, done, error (see docs/API_CONTRACT.md)
    sendMessage: (chatId, { content, attachmentIds = [], editOf }, { onEvent, signal }) =>
      http.stream(`/chats/${chatId}/messages`, {
        body: { content, attachmentIds, editOf },
        onEvent,
        signal,
      }),

    regenerate: (chatId, messageId, { onEvent, signal }) =>
      http.stream(`/chats/${chatId}/messages/${messageId}/regenerate`, { body: {}, onEvent, signal }),

    setFeedback: (chatId, messageId, value) =>
      http.put(`/chats/${chatId}/messages/${messageId}/feedback`, { value }),

    getSuggestions: async () => (await http.get('/suggestions')).items,
  };
}
