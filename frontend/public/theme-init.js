// Applies the saved appearance before the first paint so there is no flash.
// Kept as an external file (not inline) so a strict Content-Security-Policy
// can forbid inline scripts. SettingsContext keeps the cache in sync.
(function () {
  var saved = {};
  try {
    saved = JSON.parse(localStorage.getItem('b0ss.appearance')) || {};
  } catch (e) {}
  var mode =
    saved.theme === 'light' || saved.theme === 'dark'
      ? saved.theme
      : window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark';
  var root = document.documentElement;
  root.dataset.theme = mode;
  root.dataset.color = saved.colorTheme || 'default';
})();
