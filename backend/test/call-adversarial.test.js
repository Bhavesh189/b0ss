/**
 * Adversarial call tests (Bhavesh, 2026-12-18 15:41 IST): "baar baar
 * khud ko galat saabit karne ki koshish kar". Long replies must be spoken
 * WHOLE: every word of the reply must land in exactly one synthesis
 * chunk, in order — first streamed chunk + rest, and every split chunk.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { firstSpeakableChunk, splitSpokenChunks } = await import('../src/services/voice.js');

const words = (s) => String(s).split(/\s+/).filter(Boolean);

const LONG_REPLIES = [
  'Haan bhai, scene ye hai ki hunt abhi chal raha hai aur do worker recon kar rahe hain. Pehla worker subdomains nikaal raha hai, doosra API endpoints map kar raha hai. Jaise hi koi lead milegi main tumhe yahin call par bata dunga. Tab tak tum chai piyo, tension bilkul mat lo bhai.',
  'Samajh gaya bhai. Pehle main target ko browser mein khol ke poora flow dekhunga jaise ek real user karta hai. Phir login aur signup dono test honge. Uske baad authorization checks chalenge do accounts ke saath. Agar kuch mila to recording aur screenshots ke saath report banegi. Report tumhare approval ke bina submit nahi hogi.',
  'Bhai report ready hai aur severity medium lagi hai. Issue ye hai ki ek user doosre user ka invoice dekh sakta hai sirf id badal ke. Maine isko do baar reproduce kiya hai aur dono baar same result aaya. Evidence library mein save hai, recording bhi hai. Tum bolo to main isko submit karne ke liye approval card bhej dun.',
  // No punctuation at all — the chunker must still cover every word.
  'bhai ye wali line bina kisi punctuation ke bahut lambi hai aur isme bahut saare shabd hain jo ek ke baad ek bole jaane chahiye bina ruke bina kate aur poori line khatam hone tak awaaz band nahi honi chahiye chahe synthesis kitni bhi slow ho jaye kyunki user ko poori baat sunni hai aadhi nahi',
];

test('splitSpokenChunks covers every word of a long reply exactly once, in order', () => {
  for (const reply of LONG_REPLIES) {
    const chunks = splitSpokenChunks(reply);
    assert.ok(chunks.length >= 1);
    assert.deepEqual(words(chunks.join(' ')), words(reply), `word coverage lost for: ${reply.slice(0, 40)}…`);
  }
});

test('first streamed chunk + rest = the whole reply, no word lost or doubled', () => {
  for (const reply of LONG_REPLIES) {
    // Simulate the token stream: feed prefixes until a chunk fires.
    let first = null;
    for (let i = 10; i <= reply.length && !first; i += 10) first = firstSpeakableChunk(reply.slice(0, i));
    if (!first) continue; // short reply: spoken whole at generation end
    assert.ok(reply.startsWith(first), 'first chunk must be a prefix');
    const rest = reply.slice(first.length).trim();
    assert.deepEqual(words(`${first} ${rest}`), words(reply));
    // And the rest itself chunks with full coverage.
    assert.deepEqual(words(splitSpokenChunks(rest).join(' ')), words(rest));
  }
});

test('a reply that is only a short opener is never chunked away', () => {
  assert.deepEqual(splitSpokenChunks('Haan bhai.'), ['Haan bhai.']);
  assert.equal(firstSpeakableChunk('Haan bhai.'), null); // waits; spoken whole at end
});
