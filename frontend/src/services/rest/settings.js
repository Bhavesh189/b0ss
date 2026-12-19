export function createSettingsApi(http) {
  return {
    get: () => http.get('/settings'),
    // keepalive lets a save flushed on pagehide outlive the page itself
    update: (changes, { keepalive = false } = {}) => http.patch('/settings', changes, { keepalive }),
  };
}
