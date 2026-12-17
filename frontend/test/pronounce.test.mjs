// Speech-only pronunciation rules: B0SS -> "Boss" first, then every 0 -> "zero".
import test from 'node:test';
import assert from 'node:assert/strict';
import { pronounce, speakable } from '../src/features/voiceEngine/speakable.js';

test('B0SS and its spellings are spoken as Boss before the zero rule', () => {
  for (const name of ['B0SS', 'B-0-S-S', 'B 0 S S', 'BOSS']) {
    assert.match(pronounce(`Hi, I am ${name}.`), /Hi, I am Boss\./);
  }
});

test('every 0 is spoken as zero (Devanagari text gets ज़ीरो, never shunya)', () => {
  assert.equal(pronounce('Port 8080 is open'), 'Port 8 zero 8 zero is open');
  assert.ok(!/शून्य|shunya/i.test(pronounce('मुझे 0 बग मिले')));
  assert.match(pronounce('मुझे 0 बग मिले'), /ज़ीरो/);
  assert.match(speakable('**B0SS** found 10 bugs'), /Boss found 1 ?zero bugs/);
});

test('speech chunks stay within maxLen and markdown furniture is not spoken', async () => {
  const { speechChunks } = await import('../src/features/voiceEngine/speakable.js');
  const chunks = speechChunks(`start ${'x'.repeat(300)} end.`, 220);
  assert.ok(chunks.every((c) => c.length <= 220));
  const said = speakable('| Bug | Sev |\n|---|---|\n| XSS | High |\n\n---\n\n![proof shot](https://x.test/a.png) done');
  assert.ok(!said.includes('---') && !said.includes('x.test'), said);
  assert.match(said, /proof shot/);
});
