// Appearance cache validation (2026-12-19 frontend cycle): the cache is
// plain localStorage and was spread into settings unvalidated, then
// written back — a guest (no server copy to overwrite it) with a junk
// colorTheme/fontSize kept it forever, nothing selected in the picker,
// dataset.color set to junk before first paint, "false" collapsing the
// sidebar, a cached string spreading index keys into settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { cleanAppearanceValue, sanitizeAppearance, sanitizeSettings } from '../src/context/appearance.js';
import { COLOR_THEMES, DEFAULT_SETTINGS } from '../src/config/app.js';

test('valid appearance passes through untouched', () => {
  const good = { theme: 'dark', colorTheme: 'hacker', fontSize: 'large', sidebarWidth: 300, sidebarCollapsed: true };
  assert.deepEqual(sanitizeAppearance(good), good);
  assert.deepEqual(sanitizeAppearance({ theme: 'system' }), { theme: 'system' });
});

test('junk values are dropped so defaults stand; unknown keys never spread', () => {
  const junk = { theme: 'neon', colorTheme: 'x', fontSize: 42, sidebarWidth: 'wide', sidebarCollapsed: 'false', evil: 1 };
  assert.deepEqual(sanitizeAppearance(junk), {});
  assert.deepEqual({ ...DEFAULT_SETTINGS, ...sanitizeAppearance(junk) }, { ...DEFAULT_SETTINGS });
  // One bad key does not take the good ones down with it.
  assert.deepEqual(sanitizeAppearance({ ...junk, colorTheme: 'blue' }), { colorTheme: 'blue' });
});

test('non-object caches yield nothing, not index keys', () => {
  for (const bad of ['abc', 42, true, null, undefined, ['dark'], () => {}]) {
    assert.deepEqual(sanitizeAppearance(bad), {});
    assert.deepEqual(sanitizeSettings(bad), {});
  }
});

test('sidebarWidth is rounded and clamped to the server range, never NaN/Infinity', () => {
  assert.equal(cleanAppearanceValue('sidebarWidth', 99999), 380);
  assert.equal(cleanAppearanceValue('sidebarWidth', 10), 220);
  assert.equal(cleanAppearanceValue('sidebarWidth', 256.6), 257);
  assert.equal(cleanAppearanceValue('sidebarWidth', Number.NaN), undefined);
  assert.equal(cleanAppearanceValue('sidebarWidth', Number.POSITIVE_INFINITY), undefined);
  assert.equal(cleanAppearanceValue('sidebarWidth', '300'), undefined);
});

test('server/live settings keep other keys, clean appearance, drop polluting keys', () => {
  const incoming = JSON.parse('{"theme":"neon","colorTheme":"pink","replyLanguage":"hi","__proto__":{"polluted":true},"constructor":1}');
  const out = sanitizeSettings(incoming);
  assert.deepEqual(out, { replyLanguage: 'hi', colorTheme: 'pink' });
  assert.equal({}.polluted, undefined);
  assert.equal(cleanAppearanceValue('notAKey', 'dark'), undefined);
});

function runThemeInit(cache, prefersLight = false) {
  const root = { dataset: {} };
  const sandbox = {
    localStorage: { getItem: () => cache },
    window: { matchMedia: () => ({ matches: prefersLight }) },
    document: { documentElement: root },
  };
  vm.runInNewContext(readFileSync(new URL('../public/theme-init.js', import.meta.url), 'utf8'), sandbox);
  return root.dataset;
}

test('theme-init allow-lists before first paint and sets font size too', () => {
  assert.deepEqual(runThemeInit('{"theme":"dark","colorTheme":"blue","fontSize":"large"}'),
    { theme: 'dark', color: 'blue', fontSize: 'large' });
  assert.deepEqual(runThemeInit('{"theme":"neon","colorTheme":"x","fontSize":42}'),
    { theme: 'dark', color: 'default', fontSize: 'default' });
  assert.deepEqual(runThemeInit('"abc"', true), { theme: 'light', color: 'default', fontSize: 'default' });
  assert.deepEqual(runThemeInit('not json'), { theme: 'dark', color: 'default', fontSize: 'default' });
});

test('theme-init colour list stays in sync with COLOR_THEMES', () => {
  for (const { id } of COLOR_THEMES) {
    assert.equal(runThemeInit(JSON.stringify({ colorTheme: id })).color, id, id);
  }
});

// Non-appearance settings (2026-12-19 frontend cycle): sanitizeSettings
// used to pass every non-appearance key through untouched, so junk from
// the standby localStorage copy (or a live event) reached the UI raw —
// an object assistantName crashes React rendering, "false" notifications
// reads as on, an unknown replyLanguage selects nothing. Every known
// key is now held to the same bar the server schema sets; unknown keys
// are dropped instead of spreading into settings state.
test('non-appearance junk is dropped, valid values pass, locked keys hold', async () => {
  const { cleanSettingValue } = await import('../src/context/appearance.js');
  const junk = {
    assistantName: { x: 1 }, notifications: 'false', proactiveTips: 0,
    improveModels: 'yes', replyLanguage: 'xx', speakingStyle: 'loud',
    voiceId: 42, assistantAvatar: '', callAutoHangup: false, unknownKey: 1,
  };
  assert.deepEqual(sanitizeSettings(junk), {});
  assert.deepEqual(sanitizeSettings({ ...junk, replyLanguage: 'hinglish', notifications: false }),
    { replyLanguage: 'hinglish', notifications: false });
  // The name is B0SS on every surface and auto-hangup is locked on:
  // a rename / unlock attempt never lands, the locked values do.
  assert.equal(cleanSettingValue('assistantName', 'Jarvis'), undefined);
  assert.equal(cleanSettingValue('assistantName', 'B0SS'), 'B0SS');
  assert.equal(cleanSettingValue('callAutoHangup', false), undefined);
  assert.equal(cleanSettingValue('callAutoHangup', true), true);
  // voiceId: null (server default voice) or a prefixed id, as the server accepts.
  assert.equal(cleanSettingValue('voiceId', null), null);
  assert.equal(cleanSettingValue('voiceId', 'device:Microsoft Andrew'), 'device:Microsoft Andrew');
  assert.equal(cleanSettingValue('voiceId', 'no-prefix'), undefined);
  assert.equal(cleanSettingValue('voiceId', `device:${'x'.repeat(301)}`), undefined);
  assert.equal(cleanSettingValue('assistantAvatar', '  hacker  '), 'hacker');
  assert.equal(cleanSettingValue('assistantAvatar', 'x'.repeat(41)), undefined);
  assert.equal(cleanSettingValue('theme', 'dark'), 'dark');
  assert.equal(cleanSettingValue('nope', true), undefined);
});

test('standby local settings are cleaned on read and on update', async () => {
  const store = new Map([['b0ss.localSettings', JSON.stringify({
    assistantName: { x: 1 }, notifications: 'false', replyLanguage: 'hi', evil: 1,
  })]]);
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  try {
    const { createStandbyApi } = await import('../src/services/standby.js');
    const api = createStandbyApi();
    const loaded = await api.settings.get();
    assert.equal(loaded.assistantName, 'B0SS');
    assert.equal(loaded.notifications, true);
    assert.equal(loaded.replyLanguage, 'hi');
    assert.equal('evil' in loaded, false);
    const saved = await api.settings.update({ speakingStyle: 'loud', proactiveTips: false, junk: 2 });
    assert.equal(saved.speakingStyle, 'balanced');
    assert.equal(saved.proactiveTips, false);
    assert.deepEqual(JSON.parse(store.get('b0ss.localSettings')),
      { replyLanguage: 'hi', proactiveTips: false });
  } finally {
    delete globalThis.localStorage;
  }
});
