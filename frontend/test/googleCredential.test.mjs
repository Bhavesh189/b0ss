import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCredentialRouter } from '../src/components/auth/googleCredential.js';

// GIS initialize() is a page-global singleton: its one callback cannot say
// which rendered button was clicked. The router is what decides, from the
// button the user actually touched (armed), never from mount order alone.

test('armed button wins over a later-mounted card', () => {
  const router = createCredentialRouter();
  const seen = [];
  const inline = router.register((c) => seen.push(['inline', c]));
  router.register((c) => seen.push(['composer', c])); // mounts later
  inline.arm(); // user touches the inline card's button
  assert.equal(router.dispatch('tok-1'), true);
  assert.deepEqual(seen, [['inline', 'tok-1']]);
});

test('no arm falls back to the most recently mounted button', () => {
  const router = createCredentialRouter();
  const seen = [];
  router.register((c) => seen.push(['old', c]));
  router.register((c) => seen.push(['new', c]));
  assert.equal(router.dispatch('tok-2'), true);
  assert.deepEqual(seen, [['new', 'tok-2']]);
});

test('unmounted button never receives a credential, even if armed', () => {
  const router = createCredentialRouter();
  const seen = [];
  const gone = router.register((c) => seen.push(['gone', c]));
  router.register((c) => seen.push(['alive', c]));
  gone.arm();
  gone.unregister();
  assert.equal(router.dispatch('tok-3'), true);
  assert.deepEqual(seen, [['alive', 'tok-3']]);
});

test('arm is consumed by one dispatch; next falls back to latest', () => {
  const router = createCredentialRouter();
  const seen = [];
  const first = router.register((c) => seen.push(['first', c]));
  router.register((c) => seen.push(['latest', c]));
  first.arm();
  router.dispatch('tok-a');
  router.dispatch('tok-b');
  assert.deepEqual(seen, [['first', 'tok-a'], ['latest', 'tok-b']]);
});

test('junk credentials and empty registry dispatch nothing', () => {
  const router = createCredentialRouter();
  assert.equal(router.dispatch('tok-x'), false); // nobody mounted
  const seen = [];
  router.register((c) => seen.push(c));
  for (const junk of [undefined, null, '', 42, {}, [], true]) {
    assert.equal(router.dispatch(junk), false);
  }
  assert.deepEqual(seen, []);
  assert.equal(router.dispatch('real'), true);
  assert.deepEqual(seen, ['real']);
});

test('junk handlers, double unregister and arm-after-unregister are inert', () => {
  const router = createCredentialRouter();
  const seen = [];
  const junk = router.register(null);
  junk.arm();
  assert.equal(router.dispatch('tok-j'), false); // junk handler not callable
  const real = router.register((c) => seen.push(c));
  junk.unregister();
  junk.unregister();
  real.unregister();
  real.arm(); // unmounted: must not resurrect
  assert.equal(router.dispatch('tok-k'), false);
  assert.deepEqual(seen, []);
});

test('a throwing handler does not break the next dispatch', () => {
  const router = createCredentialRouter();
  const seen = [];
  const bad = router.register(() => { throw new Error('boom'); });
  router.register((c) => seen.push(c));
  bad.arm();
  assert.equal(router.dispatch('tok-1'), true);
  assert.equal(router.dispatch('tok-2'), true);
  assert.deepEqual(seen, ['tok-2']);
});
