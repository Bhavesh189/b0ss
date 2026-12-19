// Dictionaries keyed by API/stored/URL values must not resolve through
// Object.prototype: a status/kind/language of "constructor" or "toString"
// used to yield a native function — spoken aloud, passed to t(), rendered
// as a React child (crash), or iterated (throw).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { speakable } from '../src/features/voiceEngine/speakable.js';
import { metaForPath } from '../src/config/seo.js';
import { pickDeviceVoice } from '../src/features/call/voiceChoice.js';
import { recognitionLang } from '../src/features/call/turnTaking.js';

const PROTO = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];

test('speakable: prototype-named language falls back to English phrases', () => {
  for (const lang of PROTO) {
    const said = speakable('see https://example.com now', lang);
    assert.ok(!said.includes('function'), `${lang}: ${said}`);
    assert.ok(said.includes("I've put the link in the chat"), `${lang}: ${said}`);
    assert.equal(speakable('```code```', lang), 'the code is in the chat.');
  }
  // Real languages untouched.
  assert.ok(speakable('see https://example.com', 'hi').includes('लिंक चैट में भेज दिया'));
  assert.ok(speakable('see https://example.com', 'hinglish').includes('link chat mein bhej diya'));
});

test('seo: /legal/constructor is not a legal page', () => {
  for (const page of PROTO) {
    const meta = metaForPath(`/legal/${page}`);
    assert.equal(typeof meta.title, 'string', page);
    assert.ok(!meta.title.includes('function'), `${page}: ${meta.title}`);
    assert.equal(meta.robots.includes('noindex'), true, page);
  }
  assert.ok(metaForPath('/legal/terms').title.startsWith('Terms of Service'));
});

test('voiceChoice: prototype-named language does not throw, picks a voice', () => {
  const voices = [{ name: 'Microsoft Mark - English (United States)', lang: 'en-US', voiceURI: 'mark', default: true }];
  for (const lang of PROTO) assert.equal(pickDeviceVoice(voices, lang)?.voiceURI, 'mark', lang);
  assert.equal(pickDeviceVoice(voices, 'en')?.voiceURI, 'mark');
});

test('recognitionLang: prototype-named code falls back to en-IN', () => {
  for (const code of PROTO) assert.equal(recognitionLang(code), 'en-IN', code);
  assert.equal(recognitionLang('hi'), 'hi-IN');
  assert.equal(recognitionLang('bn-IN'), 'bn-IN');
});

test('JSX dictionaries keyed by API values are null-prototype maps', () => {
  const cases = [
    ['src/features/armory/PlatformCard.jsx', 'STATUS_KEY'],
    ['src/features/armory/armoryRows.js', 'MONOGRAMS'],
    ['src/features/avatarPanel/AvatarPanel.jsx', 'STEP_STATUS'],
    ['src/features/library/AllFilesView.jsx', 'KIND_BADGES'],
    ['src/pages/LibraryPage.jsx', 'KIND_BADGES'],
    ['src/features/admin/AdminAnalytics.jsx', 'TYPE_LABEL'],
    ['src/features/admin/AdminAnalytics.jsx', 'EVENT_LABEL'],
    ['src/features/admin/AdminAnalytics.jsx', 'METHOD_LABEL'],
    ['src/features/admin/AdminPayments.jsx', 'STATUS_LABEL'],
    ['src/hooks/useVoices.js', 'PREVIEW_TEXT'],
  ];
  for (const [file, name] of cases) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(src, new RegExp(`const ${name} = Object\\.assign\\(Object\\.create\\(null\\), \\{`), `${file} ${name}`);
  }
});

// Second sweep (2026-12-19 ~09:44 IST): component/scene/label maps keyed by
// URL or API values were still plain objects. /settings/constructor made
// SECTION_COMPONENTS resolve to Object itself (rendered as the section —
// crash), an API action/state of "constructor" made sceneFor return a
// native function as the scene name, highlight('…','constructor') threw,
// and t('constructor') returned a function instead of a string.
import { sceneFor, SCENES, OUTRO_MS } from '../src/features/avatar/avatarActions.js';
import { ONBOARDING_STEP_ICONS } from '../src/features/onboarding/steps.js';
import { highlight } from '../src/utils/highlight.js';
import { localCurrency } from '../src/utils/region.js';
import { t, setLocale } from '../src/i18n/index.js';

test('sceneFor: prototype-named state/action falls back, never a function', () => {
  for (const key of PROTO) {
    assert.equal(sceneFor(key, null), 'idle', key);
    assert.equal(sceneFor('thinking', key), 'think', key);
    assert.equal(SCENES[key], undefined, key);
    assert.equal(OUTRO_MS[key], undefined, key);
    assert.equal(ONBOARDING_STEP_ICONS[key], undefined, key);
    assert.equal(localCurrency(key), 'USD', key);
  }
  assert.equal(sceneFor('thinking', 'run_command'), 'terminal');
  assert.equal(SCENES.idle.computer, false);
  assert.equal(ONBOARDING_STEP_ICONS.account, 'user');
  assert.equal(localCurrency('IN'), 'INR');
  assert.equal(localCurrency('DE'), 'EUR');
});

test('highlight: prototype-named language is plain text, never throws', () => {
  for (const lang of PROTO) assert.deepEqual(highlight('const x = 1', lang), [{ type: 'plain', text: 'const x = 1' }], lang);
  assert.equal(highlight('const x = 1', 'js')[0].type, 'keyword');
});

test('i18n: prototype-named key/locale never returns a function', () => {
  for (const key of PROTO) {
    assert.equal(typeof t(key), 'string', key);
    assert.equal(typeof t(`chat.${key}`), 'string', key);
    setLocale(key);
    assert.equal(typeof t('chat.today'), 'string', key);
  }
  setLocale('en');
  assert.equal(t('chat.today'), 'Today');
});

test('JSX component/scene/label maps are null-prototype maps', () => {
  const cases = [
    ['src/pages/SettingsPage.jsx', 'SECTION_COMPONENTS'],
    ['src/components/Icon.jsx', 'ICONS'],
    ['src/features/avatar/ScreenScene.jsx', 'SCENE_VIEWS'],
    ['src/features/avatar/avatarStore.js', 'DEFAULT_LABELS'],
    ['src/features/avatar/Avatar.jsx', 'SIZES'],
    ['src/features/call/CallScreen.jsx', 'AVATAR_STATE'],
    ['src/features/settings/AppearancePanel.jsx', 'MODE_ICONS'],
    ['src/hooks/useSpeechRecognition.js', 'langByReplyLanguage'],
  ];
  for (const [file, name] of cases) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(src, new RegExp(`const ${name} = Object\\.assign\\(Object\\.create\\(null\\), \\{`), `${file} ${name}`);
  }
});
