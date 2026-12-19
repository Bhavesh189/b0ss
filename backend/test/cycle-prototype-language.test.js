/**
 * Prototype-named language/kind values must never resolve through
 * Object.prototype: a stored/Whisper language of "constructor" used to
 * make the language code itself a function, callLine returned a native
 * function to be spoken, paymentMessage threw on a prototype-named
 * kind, and speakable interpolated "function Object() { [native code] }"
 * into the spoken line.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { replyLanguageFor, sttLanguageCode, turnLanguageFor, callLine } from '../src/services/language.js';
import { paymentMessage } from '../src/config/paymentMessages.js';
import { speakable } from '../src/services/speakable.js';

const PROTO_NAMES = ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf'];

test('prototype-named languages fall back, never resolve to functions', () => {
  for (const name of PROTO_NAMES) {
    assert.equal(sttLanguageCode(name), null, `sttLanguageCode(${name})`);
    assert.equal(turnLanguageFor({ text: 'ok', sttLanguage: name }), null, `turnLanguageFor(${name})`);
    const reply = replyLanguageFor('ok', name);
    assert.equal(typeof reply.name, 'string', `replyLanguageFor(${name}).name`);
    assert.equal(callLine('checkIn', name), 'Anything else? Otherwise I will hang up.', `callLine code ${name}`);
  }
  // Real values untouched.
  assert.equal(sttLanguageCode('hindi'), 'hi');
  assert.deepEqual(turnLanguageFor({ text: 'ok', sttLanguage: 'english' }), { code: 'en', name: 'English' });
  assert.equal(replyLanguageFor('ok', 'hinglish').name, 'Hinglish (Hindi in Roman script, casual)');
});

test('callLine with a prototype-named or unknown kind never throws', () => {
  for (const kind of [...PROTO_NAMES, 'nope', undefined, null]) {
    assert.equal(typeof callLine(kind, 'en'), 'string', `callLine(${String(kind)})`);
  }
  assert.equal(callLine('bye', 'hi'), 'ठीक है, बाय!');
});

test('paymentMessage survives prototype-named language and kind', () => {
  for (const name of PROTO_NAMES) {
    assert.match(paymentMessage(name, 'approved', { tokens: 5 }), /5 tokens/, `language ${name}`);
    assert.equal(typeof paymentMessage('en', name), 'string', `kind ${name}`);
  }
  assert.match(paymentMessage('hi', 'submitted'), /भुगतान/);
});

test('speakable never speaks a native function for a prototype-named language', () => {
  for (const name of PROTO_NAMES) {
    const said = speakable('see https://example.com now', name);
    assert.ok(!said.includes('function'), `speakable(${name}): ${said}`);
    assert.ok(said.includes("I've put the link in the chat"), `speakable(${name}): ${said}`);
  }
  assert.ok(speakable('see https://example.com now', 'hi').includes('लिंक चैट में भेज दिया'));
});
