// Voice picker filters (features/settings/voiceFilters.js): server/device
// voice rows are API-shaped data — junk rows or fields must never take the
// Settings / call voice picker down, and script locales (zh-Hant-TW) must
// report their real region, not the script, as the region chip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeLocale, filterVoices, languageGroup, regionName, regionsOf } from '../src/features/settings/voiceFilters.js';

const voice = (extra = {}) => ({ id: 'v1', name: 'Aria', language: 'en', locale: 'en-IN', gender: 'female', source: 'device', tags: ['natural'], ...extra });

test('regionsOf: script subtags are not regions, India still first', () => {
  const voices = [
    voice({ locale: 'zh-Hant-TW' }),
    voice({ locale: 'en-US' }),
    voice({ locale: 'hi-IN' }),
    voice({ locale: 'sr-Latn-RS' }),
    voice({ locale: 'es-419' }),
    voice({ locale: 'en_US' }),
  ];
  assert.deepEqual(regionsOf(voices), ['IN', '419', 'RS', 'TW', 'US']);
});

test('junk voice rows and fields never throw', () => {
  const voices = [null, undefined, 42, 'Aria', [], voice({ locale: 123, name: 42, tags: 'natural' }), voice({ id: 'v2', locale: 'hi-IN', language: 'hi', name: 'Swara', tags: [] })];
  assert.deepEqual(regionsOf(voices), ['IN']);
  assert.deepEqual(regionsOf(null), []);
  assert.deepEqual(regionsOf('en-IN'), []);
  assert.equal(filterVoices(voices, { query: 'natural' }).length, 1, 'a string tags field is one searchable tag');
  assert.equal(filterVoices(voices, { query: 'swara' }).length, 1);
  assert.equal(filterVoices(null, {}).length, 0);
  assert.equal(filterVoices(voices, null).length, 2, 'junk filter object falls back to no filtering');
  assert.equal(filterVoices(voices, { query: 42 }).length, 2, 'junk query is ignored, not a crash');
  assert.equal(languageGroup(null), 'other');
  assert.equal(languageGroup({ language: 'hi-IN' }), 'hindi');
  assert.equal(languageGroup({ language: 'EN' }), 'english');
});

test('region filter matches the real region of a script locale', () => {
  const voices = [voice({ id: 'tw', locale: 'zh-Hant-TW', language: 'zh' }), voice({ id: 'us', locale: 'en-US' })];
  assert.deepEqual(filterVoices(voices, { region: 'TW' }).map((v) => v.id), ['tw']);
  assert.deepEqual(filterVoices(voices, { region: 'HANT' }), []);
});

test('describeLocale / regionName survive junk and script locales', () => {
  assert.equal(describeLocale('zh-Hant-TW'), 'Chinese · Taiwan');
  assert.equal(describeLocale('en-IN'), 'English · India');
  assert.equal(describeLocale('es-419'), 'Spanish · Latin America');
  assert.equal(describeLocale(123), '');
  assert.equal(describeLocale(null), '');
  assert.equal(describeLocale('   '), '');
  assert.equal(regionName('TW'), 'Taiwan');
  assert.equal(regionName(123), '');
  assert.equal(regionName('Hant'), '');
  assert.equal(regionName(null), '');
});
