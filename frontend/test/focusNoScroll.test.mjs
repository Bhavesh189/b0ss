// Cycle M (2026-12-17): DOM autoFocus scrolls the page/panel to the
// field on mount — the same "moves by itself" class Bhavesh flagged.
// Every autofocus surface focuses with preventScroll, once only
// (inline ref callbacks re-run on re-render and must not steal focus
// back, e.g. the ringing call re-renders every second).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (f) => readFileSync(path.join(src, f), 'utf8');

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

test('no DOM autoFocus attribute anywhere in src', () => {
  for (const file of walk(src).filter((f) => /\.(jsx|js)$/.test(f))) {
    const text = readFileSync(file, 'utf8');
    // autoFocus on a DOM element / cmdk input (the Composer/TextField
    // prop of the same name is destructured into preventScroll focus).
    assert.doesNotMatch(text, /<(button|input|textarea|select|Command\.Input)\b[^>]*\bautoFocus\b/, path.relative(src, file));
  }
});

test('autofocus surfaces focus once with preventScroll', () => {
  for (const f of [
    'components/Field.jsx',
    'features/chat/MessageBubble.jsx',
    'features/ring/IncomingCall.jsx',
    'layouts/CommandPalette.jsx',
  ]) {
    const text = read(f);
    assert.match(text, /dataset\.autofocused/, f);
    assert.match(text, /focus\(\{ preventScroll: true \}\)/, f);
  }
});

test('no bare .focus() calls left (all preventScroll)', () => {
  for (const file of walk(src).filter((f) => /\.(jsx|js)$/.test(f))) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\.focus\(\)/, path.relative(src, file));
  }
});
