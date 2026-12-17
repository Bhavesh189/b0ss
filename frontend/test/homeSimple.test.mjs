// Night frontend cycle: home ek-action, composer one footer row, assistant
// unboxed, three-column squeeze band, card grids -> hairline lists.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOME_STARTERS } from '../src/config/app.js';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (rel) => readFileSync(path.join(src, rel), 'utf8');

test('home: exactly four starters, hairline list not cards', () => {
  assert.equal(HOME_STARTERS.length, 4);
  const css = read('features/chat/HomeScreen.css');
  assert.match(css, /\.home__starters \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/s);
  assert.match(css, /\.starter \{[^}]*border-top: 1px solid var\(--border\)/s);
  assert.doesNotMatch(css, /\.starter \{[^}]*background: var\(--surface\)/s);
  assert.doesNotMatch(css, /recent-hunt/); // dead CSS gone; sidebar owns recents
});

test('onboarding: one next step only, unboxed', () => {
  const jsx = read('features/onboarding/OnboardingChecklist.jsx');
  assert.match(jsx, /filter\(\(step\) => !step\.done\)\.slice\(0, 1\)/);
  const css = read('features/onboarding/OnboardingChecklist.css');
  assert.doesNotMatch(css, /\.onboarding \{[^}]*background:/s);
});

test('composer: one footer row, flat box (no glass/lift)', () => {
  const jsx = read('features/chat/Composer.jsx');
  assert.match(jsx, /composer__footer/);
  assert.ok(jsx.indexOf('composer__nonstop') > jsx.indexOf('composer__footer'));
  assert.ok(jsx.indexOf('composer__hint') > jsx.indexOf('composer__nonstop'));
  const css = read('features/chat/Composer.css');
  assert.doesNotMatch(css, /backdrop-filter/);
  assert.doesNotMatch(read('styles/polish.css'), /composer__box \{[^}]*--lift/s);
});

test('assistant messages are unboxed plain text', () => {
  const css = read('features/chat/MessageBubble.css');
  const block = css.match(/\.message--assistant \.message__content \{([^}]+)\}/)[1];
  assert.doesNotMatch(block, /border|background|box-shadow/);
});

test('three-column squeeze band tightens centre, panel capped', () => {
  assert.match(read('features/avatarPanel/AvatarPanel.css'), /--avatar-panel-w: clamp\(264px, 22vw, 320px\)/);
  assert.match(read('layouts/AppLayout.css'), /min-width: 1100px\) and \(max-width: 1400px\)/);
});

test('goals and feed are hairline lists, not card grids', () => {
  assert.match(read('pages/GoalsPage.jsx'), /goal-list stagger/);
  assert.doesNotMatch(read('pages/GoalsPage.jsx'), /`card goal-card/);
  assert.match(read('pages/FeedPage.jsx'), /feed-list stagger/);
  assert.doesNotMatch(read('pages/FeedPage.jsx'), /"card feed-bug/);
  assert.doesNotMatch(read('styles/polish.css'), /goal-card:hover|feed-bug:hover/);
});
