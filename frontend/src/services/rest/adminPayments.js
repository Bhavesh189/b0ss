// Admin -> Payments: manual UPI payments waiting for a bank check (admins only; others get 403).
export function createAdminPaymentsApi(http) {
  return {
    list: ({ status = 'pending', q, cursor, limit = 30 } = {}) => http.get('/admin/payments', { query: { status, cursor, limit, ...(q ? { q } : {}) } }),
    approve: (id) => http.post(`/admin/payments/${encodeURIComponent(id)}/approve`, {}),
    reject: (id, note) => http.post(`/admin/payments/${encodeURIComponent(id)}/reject`, note ? { note } : {}),
  };
}
