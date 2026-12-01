export function createSettingsApi(http) {
  return {
    get: () => http.get('/settings'),
    update: (changes) => http.patch('/settings', changes),
  };
}
