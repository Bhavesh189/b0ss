// Sidebar hunt search: junk titles, Hindi composed/decomposed forms,
// Latin accents, and word order must not hide a hunt that is right there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesHuntSearch } from '../src/layouts/huntSearch.js';

test('plain substring, case-insensitive; empty query matches everything', () => {
  assert.equal(matchesHuntSearch('SEEK Bugcrowd hunt', 'seek'), true);
  assert.equal(matchesHuntSearch('SEEK Bugcrowd hunt', '  SEEK  '), true);
  assert.equal(matchesHuntSearch('SEEK Bugcrowd hunt', ''), true);
  assert.equal(matchesHuntSearch('SEEK Bugcrowd hunt', '   '), true);
  assert.equal(matchesHuntSearch('SEEK Bugcrowd hunt', 'hackerone'), false);
});

test('multi-word query matches in any order, every word required', () => {
  assert.equal(matchesHuntSearch('Bugcrowd par SEEK hunt', 'seek bugcrowd'), true);
  assert.equal(matchesHuntSearch('Bugcrowd par SEEK hunt', 'seek hackerone'), false);
  assert.equal(matchesHuntSearch('Bugcrowd par SEEK hunt', 'seek   bug'), true);
});

test('Hindi title stored composed matches a decomposed query and vice versa', () => {
  const composed = '\u0958\u093f\u0924\u093e\u092c \u0939\u0928\u094d\u091f'; // क़िताब हन्ट, क़ as one code point
  const decomposed = '\u0915\u093c\u093f\u0924\u093e\u092c';
  assert.equal(matchesHuntSearch(composed, decomposed), true);
  assert.equal(matchesHuntSearch(decomposed, '\u0958\u093f\u0924\u093e\u092c'), true);
  // Matras are vowels, not accents: किताब must not match कतब.
  assert.equal(matchesHuntSearch('\u0915\u0924\u092c', '\u0915\u093f\u0924\u093e\u092c'), false);
});

test('Latin accents fold: cafe finds Café, istanbul finds İSTANBUL', () => {
  assert.equal(matchesHuntSearch('Café target hunt', 'cafe'), true);
  assert.equal(matchesHuntSearch('Cafe target hunt', 'café'), true);
  assert.equal(matchesHuntSearch('İSTANBUL program', 'istanbul'), true);
  assert.equal(matchesHuntSearch('naïve recon', 'naive'), true);
});

test('junk title/query never throws and never matches a real query', () => {
  for (const junk of [null, undefined, 42, {}, [], true]) {
    assert.equal(matchesHuntSearch(junk, 'seek'), false, String(junk));
    assert.equal(matchesHuntSearch('SEEK hunt', junk), true, String(junk));
  }
});
