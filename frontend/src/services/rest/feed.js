export function createFeedApi(http) {
  return {
    list: ({ cursor, limit } = {}) => http.get('/feed', { query: { cursor, limit } }),
  };
}
