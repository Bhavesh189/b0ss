// Default call voice order (features/call/voiceChoice.js): human-sounding first
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickDeviceVoice, soundsMale, voiceQuality } from '../src/features/call/voiceChoice.js';

const v = (name, lang, extra = {}) => ({ name, lang, voiceURI: name, ...extra });

// What Chrome on Windows 11 (English UI, Hindi language pack) typically lists
const CHROME_WIN11 = [
  v('Microsoft David - English (United States)', 'en-US', { default: true, localService: true }),
  v('Microsoft Mark - English (United States)', 'en-US', { localService: true }),
  v('Microsoft Zira - English (United States)', 'en-US', { localService: true }),
  v('Microsoft Hemant - Hindi (India)', 'hi-IN', { localService: true }),
  v('Microsoft Kalpana - Hindi (India)', 'hi-IN', { localService: true }),
  v('Google US English', 'en-US', { localService: false }),
  v('Google UK English Female', 'en-GB', { localService: false }),
  v('Google UK English Male', 'en-GB', { localService: false }),
  v('Google हिन्दी', 'hi-IN', { localService: false }),
];

// Edge on Windows 11 adds the online natural voices (and no Google ones)
const EDGE_WIN11 = [
  ...CHROME_WIN11.filter((x) => x.name.startsWith('Microsoft')),
  v('Microsoft Aria Online (Natural) - English (United States)', 'en-US'),
  v('Microsoft Guy Online (Natural) - English (United States)', 'en-US'),
  v('Microsoft Andrew Online (Natural) - English (United States)', 'en-US'),
  v('Microsoft Brian Online (Natural) - English (United States)', 'en-US'),
  v('Microsoft Madhur Online (Natural) - Hindi (India)', 'hi-IN'),
  v('Microsoft Swara Online (Natural) - Hindi (India)', 'hi-IN'),
  v('Microsoft Prabhat Online (Natural) - English (India)', 'en-IN'),
  v('Microsoft Neerja Online (Natural) - English (India)', 'en-IN'),
];

const pick = (voices, lang, uri) => pickDeviceVoice(voices, lang, uri)?.name;

test('Edge: Natural voices first (Andrew for English, Madhur for Hindi and Hinglish)', () => {
  assert.equal(pick(EDGE_WIN11, 'en'), 'Microsoft Andrew Online (Natural) - English (United States)');
  assert.equal(pick(EDGE_WIN11, 'hi'), 'Microsoft Madhur Online (Natural) - Hindi (India)');
  assert.equal(pick(EDGE_WIN11, 'hinglish'), 'Microsoft Madhur Online (Natural) - Hindi (India)');
  const noAndrew = EDGE_WIN11.filter((x) => !/Andrew/.test(x.name));
  assert.equal(pick(noAndrew, 'en'), 'Microsoft Brian Online (Natural) - English (United States)');
  assert.equal(pick(noAndrew.filter((x) => !/Brian/.test(x.name)), 'en'), 'Microsoft Guy Online (Natural) - English (United States)');
  const noMadhur = EDGE_WIN11.filter((x) => !/Madhur/.test(x.name));
  assert.equal(pick(noMadhur, 'hi'), 'Microsoft Swara Online (Natural) - Hindi (India)');
});

test('Chrome: Google network voices before the robotic local ones', () => {
  assert.equal(pick(CHROME_WIN11, 'en'), 'Google US English');
  assert.equal(pick(CHROME_WIN11, 'hi'), 'Google हिन्दी');
  assert.equal(pick(CHROME_WIN11, 'hinglish'), 'Google हिन्दी');
  // male Google voice preferred within the same locale
  assert.equal(pick([v('Google UK English Female', 'en-GB'), v('Google UK English Male', 'en-GB')], 'en'), 'Google UK English Male');
});

test('local only: Microsoft Mark for English, Hemant for Hindi, then male names, then default', () => {
  const local = CHROME_WIN11.filter((x) => x.name.startsWith('Microsoft'));
  assert.equal(pick(local, 'en'), 'Microsoft Mark - English (United States)');
  assert.equal(pick(local, 'hi'), 'Microsoft Hemant - Hindi (India)');
  assert.equal(pick([v('Samantha', 'en-US', { default: true }), v('Daniel', 'en-GB')], 'en'), 'Daniel');
  assert.equal(pick([v('Amélie', 'fr-CA'), v('Anna', 'de-DE', { default: true })], 'en'), 'Anna');
  assert.equal(pickDeviceVoice([], 'en'), null);
  // Hindi reply with no Hindi voice at all: an Indian-English voice
  const noHindi = EDGE_WIN11.filter((x) => !x.lang.startsWith('hi'));
  assert.equal(pick(noHindi, 'hi'), 'Microsoft Prabhat Online (Natural) - English (India)');
});

test('the voice picked in Settings always wins (except a Hindi reply it cannot read)', () => {
  assert.equal(pick(EDGE_WIN11, 'en', 'Microsoft Zira - English (United States)'), 'Microsoft Zira - English (United States)');
  assert.equal(pick(EDGE_WIN11, 'en', 'Microsoft Mark - English (United States)'), 'Microsoft Mark - English (United States)');
  assert.equal(pick(EDGE_WIN11, 'hinglish', 'Microsoft Aria Online (Natural) - English (United States)'), 'Microsoft Aria Online (Natural) - English (United States)');
  assert.equal(pick(EDGE_WIN11, 'hi', 'Microsoft Zira - English (United States)'), 'Microsoft Madhur Online (Natural) - Hindi (India)');
  assert.equal(pick(EDGE_WIN11, 'en', 'gone'), 'Microsoft Andrew Online (Natural) - English (United States)');
});

test('voiceQuality badge and soundsMale', () => {
  assert.equal(voiceQuality(v('Microsoft Madhur Online (Natural) - Hindi (India)', 'hi-IN')), 'natural');
  assert.equal(voiceQuality(v('Google हिन्दी', 'hi-IN', { localService: false })), 'online');
  assert.equal(voiceQuality(v('Microsoft Mark - English (United States)', 'en-US', { localService: true })), null);
  assert.equal(soundsMale(v('Google UK English Male', 'en-GB')), true);
  assert.equal(soundsMale(v('Google UK English Female', 'en-GB')), false);
});
