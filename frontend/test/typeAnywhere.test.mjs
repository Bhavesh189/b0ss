// Type-anywhere: which keys go to the composer. Fake DOM objects only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrintableKey, shouldTypeIntoComposer } from '../src/features/chat/typeAnywhere.js';

const el = (matches = []) => ({ isConnected: true, getClientRects: () => [1], closest: (sel) => (matches.some((m) => sel.includes(m)) ? {} : null) });
const setup = ({ active, overlay = false } = {}) => {
  const composer = el();
  const body = el();
  const doc = { body, activeElement: active === 'composer' ? composer : active || body, querySelectorAll: () => (overlay ? [overlay === 'hidden' ? { closest: () => ({}), getClientRects: () => [1] } : { closest: () => null, getClientRects: () => [1] }] : []) };
  return { doc, composer };
};
const key = (k, extra = {}) => ({ key: k, keyCode: 65, ...extra });

test('printable keys only', () => {
  for (const k of ['a', 'Z', '7', '?', ' ', 'क', 'é', '😀']) assert.equal(isPrintableKey(k), true, k);
  for (const k of ['Enter', 'Tab', 'Escape', 'ArrowUp', 'F5', 'Backspace', 'Shift', 'Dead', '']) assert.equal(isPrintableKey(k), false, k);
});

test('a letter pressed on the page goes to the composer', () => {
  assert.equal(shouldTypeIntoComposer(key('h'), setup()), true);
  assert.equal(shouldTypeIntoComposer(key('H', { shiftKey: true }), setup()), true);
  assert.equal(shouldTypeIntoComposer(key('@', { ctrlKey: true, altKey: true, getModifierState: (m) => m === 'AltGraph' }), setup()), true); // AltGr layouts
});

test('exclusions: fields, shortcuts, IME, overlays, Space on buttons, hidden composer', () => {
  assert.equal(shouldTypeIntoComposer(key('a'), setup({ active: 'composer' })), false);
  assert.equal(shouldTypeIntoComposer(key('a'), setup({ active: el(['input']) })), false);
  assert.equal(shouldTypeIntoComposer(key('a'), setup({ active: el(['contenteditable']) })), false);
  assert.equal(shouldTypeIntoComposer(key('k', { ctrlKey: true }), setup()), false);
  assert.equal(shouldTypeIntoComposer(key('c', { metaKey: true }), setup()), false);
  assert.equal(shouldTypeIntoComposer(key('x', { altKey: true }), setup()), false);
  assert.equal(shouldTypeIntoComposer(key('a', { isComposing: true }), setup()), false);
  assert.equal(shouldTypeIntoComposer(key('Process', { keyCode: 229 }), setup()), false);
  assert.equal(shouldTypeIntoComposer(key('a'), setup({ overlay: true })), false); // modal / palette / call
  assert.equal(shouldTypeIntoComposer(key('a'), setup({ overlay: 'hidden' })), true); // a closed sheet left in the DOM
  assert.equal(shouldTypeIntoComposer(key(' '), setup({ active: el(['button']) })), false);
  assert.equal(shouldTypeIntoComposer(key('a'), setup({ active: el(['button']) })), true);
  assert.equal(shouldTypeIntoComposer(key('Enter'), setup()), false);
  assert.equal(shouldTypeIntoComposer(key('a', { defaultPrevented: true }), setup()), false);
  const s = setup();
  s.composer.getClientRects = () => [];
  assert.equal(shouldTypeIntoComposer(key('a'), s), false);
  assert.equal(shouldTypeIntoComposer(key('a'), { doc: s.doc, composer: null }), false);
});
