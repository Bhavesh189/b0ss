/**
 * Prototype-named stored/API values must never resolve through
 * Object.prototype in the remaining backend dictionaries: a saved
 * language of "constructor" made blocked/test-mode/recharge messages
 * return { language } with no text or dir (blank 402/blocked card),
 * sttPrompt interpolated "function Object() { [native code] }" into
 * the Whisper prompt, voiceFallbackLine returned undefined, a goal
 * status became a function, and setInboxStatus threw TypeError
 * instead of the 404 an unknown type owes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { blockedMessage } from '../src/config/blockedMessages.js';
import { testModeMessage } from '../src/config/testModeMessages.js';
import { rechargeMessage } from '../src/services/rechargeText.js';
import { sttPrompt, languageRetry } from '../src/services/stt.js';
import { toPublicItem } from '../src/services/showcase.js';
import { voiceFallbackLine } from '../src/services/voice.js';
import { toGoal } from '../src/services/goals.js';
import { setInboxStatus } from '../src/services/supportInbox.js';

const PROTO_NAMES = ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf'];

test('prototype-named languages fall back to English predefined messages', () => {
  for (const name of PROTO_NAMES) {
    for (const [label, msg] of [
      ['blocked', blockedMessage(name)],
      ['testMode', testModeMessage(name)],
      ['recharge', rechargeMessage(name)],
      ['recharge google', rechargeMessage(name, 'google')],
    ]) {
      assert.equal(msg.language, 'en', `${label}(${name}).language`);
      assert.equal(typeof msg.text, 'string', `${label}(${name}).text`);
      assert.ok(msg.text.length > 10, `${label}(${name}).text non-blank`);
      assert.equal(msg.dir, 'ltr', `${label}(${name}).dir`);
    }
  }
  // Real values untouched.
  assert.equal(blockedMessage('hinglish').language, 'hinglish');
  assert.equal(testModeMessage('hi').language, 'hi');
  assert.equal(rechargeMessage('hinglish').language, 'hinglish');
});

test('prototype-named language never reaches the Whisper prompt or retry', () => {
  for (const name of PROTO_NAMES) {
    const prompt = sttPrompt({ userLanguage: name, userName: 'Bhavesh' });
    assert.ok(!prompt.includes('native code'), `sttPrompt(${name})`);
    assert.ok(!prompt.includes('[object Object]'), `sttPrompt(${name}) object`);
    assert.equal(languageRetry({ detected: name, text: 'hello', userLanguage: name }), null);
  }
  assert.ok(sttPrompt({ userLanguage: 'en' }).startsWith('Yes, I am fine.'));
});

test('prototype-named status/platform/kind values stay plain data', async () => {
  for (const name of PROTO_NAMES) {
    assert.equal(typeof voiceFallbackLine(name), 'string', `voiceFallbackLine(${name})`);
    assert.equal(toGoal({ id: 'g1', status: name }).status, name, `toGoal(${name})`);
    assert.equal(toPublicItem({ _id: 'x', platform: name }).platformName, undefined);
    await assert.rejects(
      setInboxStatus(name, '507f1f77bcf86cd799439011', 'read'),
      (err) => err.status === 404 && err.code === 'not_found',
      `setInboxStatus(${name})`,
    );
  }
  assert.equal(toGoal({ id: 'g1', status: 'on-track' }).status, 'open');
  assert.equal(toPublicItem({ _id: 'x', platform: 'hackerone' }).platformName, 'HackerOne');
  assert.ok(voiceFallbackLine('en').length > 0);
});
