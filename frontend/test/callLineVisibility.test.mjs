/**
 * Cycle 6 call-fix: while the current line types live, only ITS saved copy
 * is hidden. Previous replies (live-typed, identical, prefix-related) stay
 * visible; when the line finishes the saved copy shows statically.
 * Plus the CallScreen hook-order guard: useState(attempt) must stay above
 * the conditional returns so isLoaded/blocked/recharge flips cannot change
 * the hook count and crash the screen.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { visibleCallLines, currentLineCopyIndex, splitCallLines } from '../src/features/call/callLineVisibility.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const msg = (content, lineId = null) => ({ role: 'assistant', content, lineId });
const user = (content) => ({ role: 'user', content });

test('previous live-typed replies stay visible while the current line types', () => {
  const messages = [
    user('pehla sawal'),
    msg('Pehla jawab jo live type hua tha.', 'turn-1'),
    user('dusra sawal'),
    msg('Dusra jawab, poora reply yahan hai.', 'turn-2'), // saved copy of current line
  ];
  const shown = visibleCallLines(messages, { text: 'Dusra jawab,', lineId: 'turn-2' });
  assert.deepEqual(shown.map((m) => m.content), ['pehla sawal', 'Pehla jawab jo live type hua tha.', 'dusra sawal'],
    'only the current line copy is hidden; the previous reply never vanishes');
});

test('an identical earlier reply is not hidden (duplicate text, different line)', () => {
  const lines = [
    { role: 'assistant', text: 'Haan, samajh gaya.', lineId: 'turn-1' },
    { role: 'user', text: 'phir se bolo' },
    { role: 'assistant', text: 'Haan, samajh gaya.', lineId: 'turn-2' },
  ];
  const shown = visibleCallLines(lines, { text: 'Haan, samajh gaya.', lineId: 'turn-2' });
  assert.equal(shown.length, 2);
  assert.equal(shown[0].lineId, 'turn-1', 'the identical prior line stays');
});

test('no lineId: only the latest prefix-related assistant line is the current copy', () => {
  const messages = [msg('Haan.'), user('aur?'), msg('Haan, bilkul sahi hai.')];
  assert.equal(currentLineCopyIndex(messages, { text: 'Haan, bilkul', lineId: null }), 2, 'latest prefix match hides');
  const priorOnly = [msg('Haan, bilkul sahi hai.'), user('kuch aur')];
  assert.equal(currentLineCopyIndex(priorOnly, { text: 'Bilkul alag jawab hai.', lineId: null }), -1,
    'a non-matching latest line is a previous reply: stays');
  const withIds = [msg('Haan, bilkul sahi hai.', 'turn-1'), user('aur?')];
  assert.equal(currentLineCopyIndex(withIds, { text: 'Haan, bilkul', lineId: null }), -1,
    'a finished line with its own lineId is never the current copy');
});

test('nothing typing: everything visible (saved copy returns, caller stills it with animate:false)', () => {
  const messages = [msg('Pehla jawab.', 'turn-1'), msg('Dusra jawab.', 'turn-2')];
  assert.equal(visibleCallLines(messages, null), messages);
});

test('CallScreen: attempt hook sits above every conditional return (flips cannot crash)', () => {
  const src = readFileSync(path.join(here, '..', 'src/features/call/CallScreen.jsx'), 'utf8');
  const hookAt = src.indexOf('const [attempt, setAttempt] = useState(0);');
  assert.ok(hookAt > 0, 'attempt state exists');
  for (const gate of ['if (!isLoaded)', 'if (user?.blocked)', 'if (needsRecharge)']) {
    assert.ok(hookAt < src.indexOf(gate), `useState(attempt) is before ${gate}`);
  }
  assert.equal(src.match(/useState\(0\)/g).length >= 1, true);
  // Exactly one attempt declaration (no second hook hiding below a return).
  assert.equal(src.split('const [attempt, setAttempt]').length - 1, 1);
});


test('message order: a next message saved during the end-grace hold goes below the live reply', () => {
  // Bhavesh 2026-12-17: he speaks again, the new message is saved while
  // B0SS's previous reply is still held on screen, and it appeared ABOVE
  // that reply. The saved copy's slot splits the list around the live line.
  const lines = [user('pehla sawal'), msg('Pehla jawab.', 'line-1'), user('dusra sawal')];
  const { before, after } = splitCallLines(lines, { text: 'Pehla jawab.', lineId: 'line-1' });
  assert.deepEqual(before.map((m) => m.content), ['pehla sawal']);
  assert.deepEqual(after.map((m) => m.content), ['dusra sawal'], 'next message below the live reply');
  // Copy is the last line: nothing after, as before.
  const tail = splitCallLines(lines.slice(0, 2), { text: 'Pehla jawab.', lineId: 'line-1' });
  assert.deepEqual(tail.before.map((m) => m.content), ['pehla sawal']);
  assert.deepEqual(tail.after, []);
  // No copy saved yet: everything stays above the live line.
  const none = splitCallLines([user('pehla sawal')], { text: 'Pehla jawab.', lineId: 'line-1' });
  assert.deepEqual(none.before.map((m) => m.content), ['pehla sawal']);
  assert.deepEqual(none.after, []);
});
