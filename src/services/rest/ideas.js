export function createIdeasApi(http) {
  return {
    list: async () => (await http.get('/ideas')).items,
    dismiss: (ideaId) => http.post(`/ideas/${ideaId}/dismiss`),
    // Creates a chat for the idea -> { chat, prompt }; the client sends `prompt` as the first message
    build: (ideaId) => http.post(`/ideas/${ideaId}/build`),
  };
}
