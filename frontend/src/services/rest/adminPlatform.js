// Admin -> Platform: Test / Production mode and who is an admin (admins only; others get 403).
export function createAdminPlatformApi(http) {
  return {
    get: () => http.get('/admin/platform'),
    health: () => http.get('/admin/health'),
    setMode: (mode) => http.put('/admin/platform/mode', { mode }),
    setLimits: (limits) => http.put('/admin/platform/limits', limits),
    grant: (email) => http.post('/admin/platform/admins', { email }),
    revoke: (email) => http.delete(`/admin/platform/admins/${encodeURIComponent(email)}`),
  };
}
