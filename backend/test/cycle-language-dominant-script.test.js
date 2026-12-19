/**
 * A quoted foreign word must not flip the reply language: any two
 * Devanagari/kana characters anywhere used to win over a whole English
 * sentence ("Explain what नमस्ते means…" was answered in Hindi).
 * A script now has to be a real share of the message's words; genuine
 * script messages with English tech terms mixed in still win.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectLanguage } from '../src/services/language.js';

test('quoted foreign word inside an English sentence stays English', () => {
  assert.equal(detectLanguage('Explain what नमस्ते means in English please')?.code, 'en');
  assert.equal(detectLanguage('What does धन्यवाद mean?')?.code, 'en');
  assert.equal(detectLanguage('Please translate こんにちは to English for me')?.code, 'en');
  assert.equal(detectLanguage('Please tell me in English what नमस्ते और धन्यवाद actually mean')?.code, 'en');
});

test('real script messages still win, English tech terms included', () => {
  assert.equal(detectLanguage('मेरे टारगेट का स्कैन शुरू करो')?.code, 'hi');
  assert.equal(detectLanguage('मुझे example.com scan करके बताओ क्या मिला')?.code, 'hi');
  assert.equal(detectLanguage('मुझे login page पर XSS vulnerability check करके report बनाओ')?.code, 'hi');
  assert.equal(detectLanguage('example.com पर XSS check करो')?.code, 'hi');
  assert.equal(detectLanguage('இந்த தளத்தை ஸ்கேன் செய்')?.code, 'ta');
  assert.equal(detectLanguage('今日は世界のテストです')?.code, 'ja');
  assert.equal(detectLanguage('你好世界这是一个测试')?.code, 'zh');
  assert.equal(detectLanguage('धन्यवाद')?.code, 'hi');
  assert.equal(detectLanguage('मुझे बताओ こんにちは का मतलब क्या होता है')?.code, 'hi');
});

test('roman Hindi around a quoted Devanagari word stays Hinglish', () => {
  assert.equal(detectLanguage('Hello bhai, मेरा target scan karo please')?.code, 'hinglish');
  assert.equal(detectLanguage('Is target ka recon karo bhai')?.code, 'hinglish');
  assert.equal(detectLanguage('Please scan the login page for XSS')?.code, 'en');
  assert.equal(detectLanguage('ok'), null);
});
