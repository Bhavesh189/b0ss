// Admin → Overview / Users / Activity (admins in ADMIN_EMAILS only; others get 403).
// Served by the main B0SS API, so it works while the laptop controller is off.
export function createAdminAnalyticsApi(http) {
  return {
    stats: ({ days = 30 } = {}) => http.get('/admin/stats', { query: { days } }),
    users: ({ page = 1, limit = 25, q = '', type = '', deviceHash = '', blocked = '' } = {}) => http.get('/admin/users', { query: { page, limit, ...(q && { q }), ...(type && { type }), ...(deviceHash && { deviceHash }), ...(blocked && { blocked }) } }),
    user: (id) => http.get(`/admin/users/${encodeURIComponent(id)}`),
    blockUser: (id) => http.post(`/admin/users/${encodeURIComponent(id)}/block`, {}),
    unblockUser: (id) => http.post(`/admin/users/${encodeURIComponent(id)}/unblock`, {}),
    grantTokens: (id, amount) => http.post(`/admin/users/${encodeURIComponent(id)}/grant-tokens`, { amount }),
    bulkDeleteUsers: (userIds) => http.post('/admin/users/bulk-delete', { userIds }),
    activity: ({ page = 1, limit = 50, type = '', from = '', to = '', userId = '' } = {}) =>
      http.get('/admin/activity', { query: { page, limit, ...(type && { type }), ...(from && { from }), ...(to && { to }), ...(userId && { userId }) } }),
    exportCsv: () => http.download('/admin/export.csv', { accept: 'text/csv' }),
  };
}
