// Admin → Usage & revenue (admins in ADMIN_EMAILS only; others get 403)
export function createAdminUsageApi(http) {
  return {
    get: ({ days = 30 } = {}) => http.get('/admin/usage', { query: { days } }),
    // Per-user usage as a CSV file (Blob)
    exportCsv: ({ days = 30 } = {}) => http.download('/admin/usage.csv', { query: { days }, accept: 'text/csv' }),
  };
}
