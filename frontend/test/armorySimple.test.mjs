// Armory simplicity: platforms are a hairline list (like Goals/Feed),
// meta/login/trust unboxed, no hover lift in the polish layer.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (rel) => readFileSync(path.join(src, rel), 'utf8');

test('armory platforms: hairline list, not a card grid', () => {
  assert.match(read('features/armory/PlatformGrid.jsx'), /platform-list stagger/);
  assert.doesNotMatch(read('features/armory/PlatformGrid.jsx'), /platform-grid|layout="grid"/);
  assert.doesNotMatch(read('features/armory/PlatformCard.jsx'), /`card platform-card/);
  const css = read('features/armory/Armory.css');
  assert.match(css, /\.platform-list > \.platform-card \{[^}]*border-top: 1px solid var\(--border\)/s);
  assert.match(css, /\.platform-list > \.platform-card:last-child \{[^}]*border-bottom/s);
  assert.doesNotMatch(css, /\.platform-grid/);
});

test('armory inner boxes removed: meta, login, trust, list container', () => {
  const css = read('features/armory/Armory.css');
  const block = (re) => css.match(re)[1];
  assert.doesNotMatch(block(/\.platform-card__meta \{([^}]+)\}/), /background|border-radius/);
  assert.doesNotMatch(block(/\.platform-card__login \{([^}]+)\}/), /border: 1px|border-radius/);
  assert.doesNotMatch(block(/\.trust-notice \{([^}]+)\}/), /background|border-radius/);
  assert.doesNotMatch(block(/\.armory-list \{([^}]+)\}/), /background|border-radius/);
});

test('polish layer: no radius/shadow/hover-lift for armory rows', () => {
  const polish = read('styles/polish.css');
  assert.doesNotMatch(polish, /platform-card:hover/);
  assert.doesNotMatch(polish, /:root \.trust-notice/);
});
