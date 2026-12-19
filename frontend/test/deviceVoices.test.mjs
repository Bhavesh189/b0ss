// Device voice report: what the browser sends so B0SS can suggest real voices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickReportedVoices, deviceLabel, MAX_REPORTED_VOICES } from '../src/utils/deviceVoices.js';

const voice = (name, lang, extra = {}) => ({ name, lang, voiceURI: name, localService: true, default: false, ...extra });

test('caps the list and puts English/Hindi voices first', () => {
  const many = [
    ...Array.from({ length: 50 }, (_, i) => voice(`Foreign ${i}`, 'de-DE')),
    voice('Microsoft Mark - English (United States)', 'en-US'),
    voice('Microsoft Madhur - Hindi (India)', 'hi-IN'),
    ...Array.from({ length: 20 }, (_, i) => voice(`Other ${i}`, 'fr-FR')),
  ];
  const picked = pickReportedVoices(many);
  assert.equal(picked.length, MAX_REPORTED_VOICES);
  assert.deepEqual(picked.slice(0, 2).map((v) => v.name), ['Microsoft Mark - English (United States)', 'Microsoft Madhur - Hindi (India)']);
});

test('shapes each voice to plain fields and drops nameless ones', () => {
  const [v, ...rest] = pickReportedVoices([{ name: 'Google UK English Male', lang: 'en-GB', voiceURI: 'Google UK English Male', localService: false, default: true, extra: 'x' }, { name: '', lang: 'en' }]);
  assert.deepEqual(v, { name: 'Google UK English Male', lang: 'en-GB', voiceURI: 'Google UK English Male', localService: false, default: true });
  assert.equal(rest.length, 0);
});

test('device label is short and non-identifying', () => {
  assert.equal(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0'), 'Edge on Windows');
  assert.equal(deviceLabel('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36'), 'Chrome on Android');
  assert.equal(deviceLabel(''), 'Browser');
});

test('field caps never split a grapheme (no lone surrogate sent to server)', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const [v] = pickReportedVoices([{
    name: `${'a'.repeat(119)}🇮🇳 voice`,
    lang: `${'e'.repeat(19)}🇮🇳`,
    voiceURI: `${'u'.repeat(299)}🇮🇳`,
  }]);
  assert.ok(v.name.length <= 120 && !lone.test(v.name), `name: ${JSON.stringify(v.name.slice(-4))}`);
  assert.ok(v.lang.length <= 20 && !lone.test(v.lang));
  assert.ok(v.voiceURI.length <= 300 && !lone.test(v.voiceURI));
  assert.ok(!v.name.endsWith('…'), 'data cap adds no ellipsis');
});
