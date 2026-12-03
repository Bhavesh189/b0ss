// Default call voice order (features/call/voiceChoice.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickDeviceVoice, soundsMale } from '../src/features/call/voiceChoice.js';

const v = (name, lang, extra = {}) => ({ name, lang, voiceURI: name, ...extra });

// What Chrome on Windows 11 (English UI, Hindi language pack) typically lists
const CHROME_WIN11 = [
  v('Microsoft David - English (United States)', 'en-US', { default: true }),
  v('Microsoft Mark - English (United States)', 'en-US'),
  v('Microsoft Zira - English (United States)', 'en-US'),
  v('Microsoft Hemant - Hindi (India)', 'hi-IN'),
  v('Microsoft Kalpana - Hindi (India)', 'hi-IN'),
  v('Google US English', 'en-US'),
  v('Google UK English Female', 'en-GB'),
  v('Google UK English Male', 'en-GB'),
  v('Google हिन्दी', 'hi-IN'),
];

// Edge on Windows 11 adds the online natural voices
const EDGE_WIN11 = [
  ...CHROME_WIN11.filter((x) => x.name.startsWith('Microsoft')),
  v('Microsoft Aria Online (Natural) - English (United States)', 'en-US'),
  v('Microsoft Guy Online (Natural) - English (United States)', 'en-US'),
  v('Microsoft Andrew Online (Natural) - English (United States)', 'en-US'),
  v('Microsoft Madhur Online (Natural) - Hindi (India)', 'hi-IN'),
  v('Microsoft Swara Online (Natural) - Hindi (India)', 'hi-IN'),
  v('Microsoft Prabhat Online (Natural) - English (India)', 'en-IN'),
  v('Microsoft Neerja Online (Natural) - English (India)', 'en-IN'),
];

const pick = (voices, lang, uri) => pickDeviceVoice(voices, lang, uri)?.name;

test('default is Microsoft Mark for English and Hinglish', () => {
  assert.equal(pick(CHROME_WIN11, 'en'), 'Microsoft Mark - English (United States)');
  assert.equal(pick(CHROME_WIN11, 'hinglish'), 'Microsoft Mark - English (United States)');
  assert.equal(pick(EDGE_WIN11, 'en'), 'Microsoft Mark - English (United States)');
  // Also matches an online "Mark" name variant
  assert.equal(pick([v('Microsoft Mark Online (Natural) - English (United States)', 'en-US'), v('Google US English', 'en-US')], 'en'), 'Microsoft Mark Online (Natural) - English (United States)');
  // The exact local name he picked wins over a variant
  assert.equal(pick([v('Microsoft Mark Online (Natural) - English (United States)', 'en-US'), v('Microsoft Mark – English (United States)', 'en-US')], 'en'), 'Microsoft Mark – English (United States)');
});

test('Hindi: Madhur, else a male Hindi voice, else any Hindi voice, never an English-only voice first', () => {
  assert.equal(pick(EDGE_WIN11, 'hi'), 'Microsoft Madhur Online (Natural) - Hindi (India)');
  assert.equal(pick(CHROME_WIN11, 'hi'), 'Microsoft Hemant - Hindi (India)');
  const noMale = CHROME_WIN11.filter((x) => x.name !== 'Microsoft Hemant - Hindi (India)');
  assert.equal(pick(noMale, 'hi'), 'Google हिन्दी'); // Google ranks above Microsoft Kalpana
  const noHindi = EDGE_WIN11.filter((x) => !x.lang.startsWith('hi'));
  assert.equal(pick(noHindi, 'hi'), 'Microsoft Prabhat Online (Natural) - English (India)');
});

test('fallbacks when Mark is missing: Guy, Andrew, then a male-sounding name, then device default', () => {
  const noMark = EDGE_WIN11.filter((x) => !/Mark/.test(x.name));
  assert.equal(pick(noMark, 'en'), 'Microsoft Guy Online (Natural) - English (United States)');
  assert.equal(pick(noMark.filter((x) => !/Guy/.test(x.name)), 'en'), 'Microsoft Andrew Online (Natural) - English (United States)');
  // macOS-like list: Daniel (en-GB, male) beats Samantha
  assert.equal(pick([v('Samantha', 'en-US', { default: true }), v('Daniel', 'en-GB')], 'en'), 'Daniel');
  // Google list: "UK English Male" beats "UK English Female"
  assert.equal(pick([v('Google UK English Female', 'en-GB'), v('Google UK English Male', 'en-GB')], 'en'), 'Google UK English Male');
  // No English voice at all: device default
  assert.equal(pick([v('Amélie', 'fr-CA'), v('Anna', 'de-DE', { default: true })], 'en'), 'Anna');
  assert.equal(pickDeviceVoice([], 'en'), null);
});

test('the voice picked in Settings always wins (except a Hindi reply it cannot read)', () => {
  assert.equal(pick(EDGE_WIN11, 'en', 'Microsoft Zira - English (United States)'), 'Microsoft Zira - English (United States)');
  assert.equal(pick(EDGE_WIN11, 'hinglish', 'Microsoft Aria Online (Natural) - English (United States)'), 'Microsoft Aria Online (Natural) - English (United States)');
  assert.equal(pick(EDGE_WIN11, 'hi', 'Microsoft Swara Online (Natural) - Hindi (India)'), 'Microsoft Swara Online (Natural) - Hindi (India)');
  assert.equal(pick(EDGE_WIN11, 'hi', 'Microsoft Zira - English (United States)'), 'Microsoft Madhur Online (Natural) - Hindi (India)');
  // A pick that is no longer on this device: back to the default
  assert.equal(pick(CHROME_WIN11, 'en', 'gone'), 'Microsoft Mark - English (United States)');
});

test('soundsMale: male names yes, Female no', () => {
  assert.equal(soundsMale(v('Google UK English Male', 'en-GB')), true);
  assert.equal(soundsMale(v('Google UK English Female', 'en-GB')), false);
  assert.equal(soundsMale(v('Microsoft Ravi - English (India)', 'en-IN')), true);
  assert.equal(soundsMale(v('Microsoft Heera - English (India)', 'en-IN')), false);
});
