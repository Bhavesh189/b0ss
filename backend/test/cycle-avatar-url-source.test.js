/**
 * Non-stop cycle — avatar URL verified at the source. toUser already
 * refused a junk avatarKey, but publicAvatarUrl itself signed whatever
 * it was handed, and the admin payments / support inbox callers passed
 * stored keys straight in: an object key signed a "[object Object]"
 * URL, a path-like key signed a URL avatarFile will always 404, and
 * either hid the valid Google photo behind it. The signer must fail
 * closed (null) so every caller falls back; valid keys stay exact.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { publicAvatarUrl } = await import('../src/services/files.js');

const ID = '0123456789abcdef01234567';

test('valid uploaded avatar signs exactly as before', () => {
  const url = publicAvatarUrl({ _id: ID, avatarKey: 'avatar-1730000000000.png' });
  assert.match(url, new RegExp(`\/media/avatars/${ID}/avatar-1730000000000\\.png\\?exp=\\d+&sig=`));
  // Legacy plain filename (accounts accepted these) still signs.
  assert.match(
    publicAvatarUrl({ _id: ID, avatarKey: 'my-photo_1.jpg' }),
    new RegExp(`\/media/avatars/${ID}/my-photo_1\\.jpg\\?exp=\\d+&sig=`),
  );
});

test('junk avatarKey signs nothing, so callers fall back to Google photo', () => {
  const junk = [
    { toString: () => 'avatar-1.png' }, ['avatar-1.png'], 42, true,
    '', '  ', '../secret.png', 'a/b.png', 'a\\b.png', 'a b.png',
    '.hidden.png', 'a..png', 'x'.repeat(201), 'avatar-1.png?exp=1',
    'avatar-1.png#frag', 'avatar\n1.png', null, undefined,
  ];
  for (const avatarKey of junk) {
    assert.equal(publicAvatarUrl({ _id: ID, avatarKey }), null, JSON.stringify(avatarKey));
  }
});

test('junk user id signs nothing', () => {
  for (const _id of [{}, [], '', 'a/b', '..', 'x'.repeat(81), null, undefined]) {
    assert.equal(publicAvatarUrl({ _id, avatarKey: 'avatar-1.png' }), null, JSON.stringify(_id));
  }
  assert.equal(publicAvatarUrl(null), null);
  assert.equal(publicAvatarUrl(undefined), null);
});

test('3000-trial junk fuzz never signs a junk shape', () => {
  const chars = 'abcXYZ019._-/\\ ?#\n\t';
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let i = 0; i < 3000; i += 1) {
    const len = Math.floor(rand() * 30);
    let key = '';
    for (let j = 0; j < len; j += 1) key += chars[Math.floor(rand() * chars.length)];
    const url = publicAvatarUrl({ _id: ID, avatarKey: key });
    if (url !== null) {
      assert.match(url, new RegExp(`\/media/avatars/${ID}/[A-Za-z0-9][A-Za-z0-9._-]{0,199}\\?exp=\\d+&sig=`));
      assert.ok(!url.includes('..'), url);
    }
  }
});
