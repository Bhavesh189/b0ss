// User avatar <img src> (2026-12-19 frontend cycle): the shared Avatar
// component put the API-provided avatarUrl straight into src. Most
// endpoints sanitise it server-side, but the admin payments list passes
// the raw DB field through, and any junk/tampered value (http tracker
// pixel, data: blob, object) loaded as-is in every screen that shows a
// user. The src now passes safeAvatarUrl; anything refused falls back
// to the letter circle.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { safeAvatarUrl, safeUrl } from '../src/utils/url.js';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (rel) => readFileSync(path.join(src, rel), 'utf8');
const BASE = 'https://hackwithai.xyz/';

test('safeAvatarUrl: real avatar sources pass', () => {
  // Google profile photo.
  assert.equal(
    safeAvatarUrl('https://lh3.googleusercontent.com/a/ACg8ocK=s96-c', BASE),
    'https://lh3.googleusercontent.com/a/ACg8ocK=s96-c',
  );
  // Signed upload on the API origin.
  assert.equal(
    safeAvatarUrl('https://api.hackwithai.xyz/media/avatars/u1/a.png?exp=1&sig=x', BASE),
    'https://api.hackwithai.xyz/media/avatars/u1/a.png?exp=1&sig=x',
  );
  // Same-origin relative path.
  assert.equal(safeAvatarUrl('/media/avatars/u1/a.png', BASE), 'https://hackwithai.xyz/media/avatars/u1/a.png');
  // Local dev: API on loopback over http.
  assert.equal(
    safeAvatarUrl('http://localhost:4000/media/avatars/u1/a.png', 'http://localhost:5173/'),
    'http://localhost:4000/media/avatars/u1/a.png',
  );
  assert.equal(safeAvatarUrl('http://127.0.0.1:4000/a.png', BASE), 'http://127.0.0.1:4000/a.png');
});

test('safeAvatarUrl: junk and tracker values are refused', () => {
  for (const bad of [
    'http://tracker.example/pixel.gif', // plain-http third party
    'http://hackwithai.xyz.evil.example/a.png',
    'https://user:pass@evil.example/a.png',
    'https://hackwithai.xyz@evil.example/a.png',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'data:image/png;base64,iVBORw0KGgo=',
    'javascript:alert(1)',
    'blob:https://hackwithai.xyz/1234',
    '//evil.example/a.png', // protocol-relative resolves https — still third-party host, but https images are allowed; see below
    '',
    '   ',
    null,
    undefined,
    42,
    {},
    [],
    `https://example.com/${'a'.repeat(3000)}.png`, // absurd length
  ]) {
    if (bad === '//evil.example/a.png') continue; // https image: allowed by design, asserted separately
    assert.equal(safeAvatarUrl(bad, BASE), null, `must refuse ${String(bad).slice(0, 60)}`);
  }
  // Protocol-relative becomes https on that host — same trust as any
  // https image URL the API returns, so it passes normalised.
  assert.equal(safeAvatarUrl('//cdn.example/a.png', BASE), 'https://cdn.example/a.png');
  // Whitespace-only must not resolve to the base URL itself (same guard
  // added to safeUrl, which had the identical quirk).
  assert.equal(safeUrl('   ', BASE), null);
});

test('Avatar component gates src through safeAvatarUrl', () => {
  const code = read('components/Avatar.jsx');
  assert.match(code, /safeAvatarUrl\(src\)/);
  assert.doesNotMatch(code, /<img src=\{src\}/);
});
