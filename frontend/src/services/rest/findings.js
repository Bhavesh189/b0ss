// Findings: War Room finding nodes, with CVSS scores.
export function createFindingsApi(http) {
  return {
    // -> { items, nextCursor, summary: { warRoomFindings, confirmed, suspected, canonical? } }
    list: ({ severity, target, chatId, limit, cursor } = {}) => http.get('/findings', { query: { severity, target, chatId, limit, cursor } }),
    // -> { vector, score, severity }
    cvss: (vector) => http.get('/findings/cvss', { query: { vector } }),
    // -> { chatId, summary, actors, rows } redacted authz matrix (read-only)
    authzMatrix: (chatId) => http.get('/authz-matrix', { query: { chatId } }),
  };
}
