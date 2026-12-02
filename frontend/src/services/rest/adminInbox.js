// Admin -> Inbox: feedback and issue reports from users (admins only; others get 403).
export function createAdminInboxApi(http) {
  return {
    list: ({ type = 'all', status = 'open', cursor, limit = 30 } = {}) => http.get('/admin/inbox', { query: { type, status, cursor, limit } }),
    update: (type, id, { status }) => http.patch(`/admin/inbox/${encodeURIComponent(type)}/${encodeURIComponent(id)}`, { status }),
  };
}
