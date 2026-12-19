// Applies the saved appearance before the first paint so there is no flash.
// Kept as an external file (not inline) so a strict Content-Security-Policy
// can forbid inline scripts. SettingsContext keeps the cache in sync.
// The cache is plain localStorage, so values are allow-listed here too:
// junk must fall back to the defaults, never reach the dataset. Keep
// these lists in sync with COLOR_THEMES / FONT_SIZES in src/config/app.js
// (frontend/test/appearance.test.mjs guards the colour list).
(function () {
  var saved = {};
  try {
    saved = JSON.parse(localStorage.getItem('b0ss.appearance')) || {};
  } catch (e) {}
  if (typeof saved !== 'object' || Array.isArray(saved)) saved = {};
  var mode =
    saved.theme === 'light' || saved.theme === 'dark'
      ? saved.theme
      : window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark';
  var colors = ['default', 'blue', 'purple', 'green', 'orange', 'pink', 'mono', 'hacker', 'midnight'];
  var fontSizes = ['small', 'default', 'large'];
  var root = document.documentElement;
  root.dataset.theme = mode;
  root.dataset.color = colors.indexOf(saved.colorTheme) >= 0 ? saved.colorTheme : 'default';
  root.dataset.fontSize = fontSizes.indexOf(saved.fontSize) >= 0 ? saved.fontSize : 'default';
})();
