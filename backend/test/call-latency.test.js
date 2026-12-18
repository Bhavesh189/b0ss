/**
 * Call latency (Bhavesh, 2026-12-17: "replies very late, wants instant
 * like Muse"). The pure pieces of the fix:
 *  - firstSpeakableChunk: the first sentence/clause is spoken as soon as
 *    it exists in the LLM stream (the old gate needed a 20+ char sentence
 *    AND the next word, so short/single-sentence replies waited for the
 *    whole generation);
 *  - splitSpokenChunks: a long line is synthesized sentence by sentence,
 *    each sent while the previous plays;
 *  - voiceToolsFor: hunt/connect/vault tool schemas (prompt tokens before
 *    the first token) only on turns that could need them.
 * No AI/TTS calls: everything here is local and deterministic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { firstSpeakableChunk, splitSpokenChunks, voiceToolsFor } = await import('../src/services/voice.js');

test('first chunk: a short opener is speakable as soon as its sentence ends', () => {
  // Old gate: "Haan bhai." is 10 chars (< 20) — never fired; the reply was
  // spoken only after the full generation finished.
  assert.equal(firstSpeakableChunk('Haan bhai. '), 'Haan bhai.');
  assert.equal(firstSpeakableChunk('Haan bhai. Main check karta hoon.'), 'Haan bhai.');
  assert.equal(firstSpeakableChunk('Theek hai, samajh gaya. '), 'Theek hai, samajh gaya.');
  assert.equal(firstSpeakableChunk('हाँ भाई। '), 'हाँ भाई।');
});

test('first chunk: waits while the sentence may still grow', () => {
  assert.equal(firstSpeakableChunk('Haan bhai'), null, 'no sentence end yet');
  assert.equal(firstSpeakableChunk('Haan bhai.'), null, 'punctuation at buffer end may still grow ("...")');
  assert.equal(firstSpeakableChunk('Dr. '), null, 'abbreviation too short to speak alone');
  assert.equal(firstSpeakableChunk(''), null);
});

test('first chunk: a clause fires when the first sentence runs long', () => {
  const seen = 'Haan bhai, main abhi usi target ko check kar raha hoon, thoda ruko';
  assert.equal(firstSpeakableChunk(seen), 'Haan bhai, main abhi usi target ko check kar raha hoon,');
  // A short clause does not fire: speaking "Haan bhai," alone sounds broken.
  assert.equal(firstSpeakableChunk('Haan bhai, main check'), null);
});

test('first chunk: a long unpunctuated run is cut at a word boundary', () => {
  const seen = 'main abhi usi program ke saare subdomains aur open ports ek ek karke check kar raha hoon bhai';
  const chunk = firstSpeakableChunk(seen);
  assert.ok(chunk && chunk.length >= 32 && chunk.length <= 56, `chunk ${chunk?.length} chars`);
  assert.ok(seen.startsWith(chunk), 'chunk is a prefix: the rest is a plain slice');
});

test('timing: first audio can start after ~1 short sentence of tokens, not the whole reply', () => {
  // Simulate a token stream: the chunk must be available long before the
  // full reply has arrived.
  const reply = 'Haan bhai. Main abhi scan shuru karta hoon, pehle subdomains dekhunga phir ports check karunga.';
  let seen = '';
  let firedAt = null;
  for (const word of reply.split(' ')) {
    seen = seen ? `${seen} ${word}` : word;
    if (firstSpeakableChunk(`${seen} `)) { firedAt = seen.length; break; }
  }
  assert.ok(firedAt !== null && firedAt <= 12, `fired after ${firedAt} chars of ${reply.length}`);
});

test('splitSpokenChunks: first sentence alone, rest merged, line reassembles', () => {
  const line = 'Theek hai Bhavesh, main abhi scan shuru karta hoon. Pehle subdomains dekhunga. Phir open ports check karunga. Aur login pages bhi dekhunga, phir report dunga.';
  const chunks = splitSpokenChunks(line);
  assert.equal(chunks[0], 'Theek hai Bhavesh, main abhi scan shuru karta hoon.');
  assert.ok(chunks.length >= 2);
  assert.equal(chunks.join(' '), line);
  assert.deepEqual(splitSpokenChunks('Haan bhai.'), ['Haan bhai.'], 'short line is one chunk');
  assert.deepEqual(splitSpokenChunks(''), []);
  const long = `${'word '.repeat(80).trim()}.`;
  const longChunks = splitSpokenChunks(long);
  assert.ok(longChunks.every((c) => c.length <= 220), 'no chunk is a synthesis marathon');
  assert.equal(longChunks.join(' '), long);
});

test('voiceToolsFor: ordinary talk skips the hunt tools, a hunt request keeps them', () => {
  const names = (text, opts) => voiceToolsFor(text, opts).map((t) => t.function.name);
  // account_action is ALWAYS offered (Bhavesh, 2026-12-18: full account
  // access, "reset avtar" must work however spelled); hunt tools are not.
  assert.deepEqual(names('kya haal hai bhai'), ['end_call', 'mute_user', 'account_action']);
  assert.deepEqual(names('mera naam kya hai'), ['end_call', 'mute_user', 'account_action']);
  for (const ask of ['example.com hack kar de', 'is program ko scan karo', 'meri report ka status batao', 'HackerOne connect karna hai', 'login ke liye token chahiye', 'इस प्रोग्राम को स्कैन करो']) {
    assert.ok(names(ask).includes('start_hunt'), ask);
    assert.ok(names(ask).includes('request_vault_secret'), ask);
  }
  assert.deepEqual(names('example.com hack kar de', { withCallTools: false }), ['end_call', 'mute_user']);
});
