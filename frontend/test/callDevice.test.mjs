// Call screen and the device: speaker memory, output switching, wake lock, proximity.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWakeLock, isNear, loadOutputId, loadSpeakerOn, outputChoices, outputSupport, proximitySupport, saveOutputId, saveSpeakerOn, watchProximity } from '../src/features/call/callDevice.js';

const memoryStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};

test('speaker on/off and the output are remembered per device; speaker defaults to on', () => {
  const store = memoryStorage();
  assert.equal(loadSpeakerOn(store), true);
  saveSpeakerOn(false, store);
  assert.equal(loadSpeakerOn(store), false);
  saveSpeakerOn(true, store);
  assert.equal(loadSpeakerOn(store), true);
  assert.equal(loadOutputId(store), null);
  saveOutputId('abc', store);
  assert.equal(loadOutputId(store), 'abc');
  saveOutputId(null, store);
  assert.equal(loadOutputId(store), null);
  // storage that throws (private mode) never breaks the call
  const broken = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); } };
  assert.equal(loadSpeakerOn(broken), true);
  saveSpeakerOn(false, broken);
});

test('output choices: offered only with real switching support and 2+ named outputs', () => {
  class Media {}
  Media.prototype.setSinkId = () => {};
  const chrome = { HTMLMediaElement: Media, navigator: { mediaDevices: {} } };
  const safari = { HTMLMediaElement: class {}, navigator: { mediaDevices: {} } };
  assert.deepEqual(outputSupport(chrome), { mediaSink: true, contextSink: false, picker: false });
  assert.equal(outputSupport(safari).mediaSink, false);
  const devices = [
    { kind: 'audioinput', deviceId: 'mic', label: 'Mic' },
    { kind: 'audiooutput', deviceId: 'hp', label: 'Headphones' },
    { kind: 'audiooutput', deviceId: 'default', label: 'Default - Speakers' },
  ];
  assert.deepEqual(outputChoices(devices, outputSupport(chrome)).map((d) => d.id), ['default', 'hp']);
  assert.deepEqual(outputChoices(devices, outputSupport(safari)), [], 'no setSinkId: nothing to pick');
  assert.deepEqual(outputChoices([devices[2]], outputSupport(chrome)), [], 'one output: nothing to pick');
  assert.deepEqual(outputChoices([{ kind: 'audiooutput', deviceId: 'a', label: '' }, { kind: 'audiooutput', deviceId: 'b', label: '' }], outputSupport(chrome)), [], 'no labels: cannot tell them apart');
});

test('wake lock: taken on start, re-taken when the tab is visible again, released on stop', async () => {
  const events = {};
  const doc = { visibilityState: 'visible', addEventListener: (k, f) => (events[k] = f), removeEventListener: (k) => delete events[k] };
  let requests = 0;
  let released = 0;
  let sentinel = null;
  const nav = {
    wakeLock: {
      async request(type) {
        assert.equal(type, 'screen');
        requests += 1;
        const listeners = {};
        sentinel = { addEventListener: (k, f) => (listeners[k] = f), release: async () => { released += 1; listeners.release?.(); }, drop: () => listeners.release?.() };
        return sentinel;
      },
    },
  };
  const lock = createWakeLock(nav, doc);
  assert.equal(lock.isSupported, true);
  assert.equal(await lock.start(), true);
  assert.equal(requests, 1);
  // The browser drops the lock when the tab hides: the lock is re-taken
  // when the tab is visible again. This path had no coverage before — the
  // test name promised it but never fired visibilitychange.
  sentinel.drop();
  assert.equal(requests, 1, 'dropping alone does not re-take');
  await events.visibilitychange();
  assert.equal(requests, 2, 're-taken when visible again');
  lock.stop();
  assert.equal(released, 1);
  assert.equal(events.visibilitychange, undefined);
  // unsupported browser: no-op, no throw
  const none = createWakeLock({}, doc);
  assert.equal(none.isSupported, false);
  assert.equal(await none.start(), false);
  none.stop();
});

test('proximity: used only where the browser really has it', () => {
  assert.equal(proximitySupport({}), null, 'Chrome / Safari today: nothing');
  assert.equal(proximitySupport({ ProximitySensor: function () {} }), 'sensor');
  assert.equal(proximitySupport({ ondeviceproximity: null }), 'events');
  assert.equal(isNear({ near: true }), true);
  assert.equal(isNear({ distance: 1, max: 5 }), true);
  assert.equal(isNear({ value: 8, max: 8 }), false);
  assert.equal(isNear({}), false);

  // no sensor: watchProximity does nothing
  const calls = [];
  watchProximity((near) => calls.push(near), {})();
  assert.deepEqual(calls, []);

  // legacy events: near / far, and far again on stop
  const handlers = {};
  const win = { onuserproximity: null, addEventListener: (k, f) => (handlers[k] = f), removeEventListener: (k) => delete handlers[k] };
  const stop = watchProximity((near) => calls.push(near), win);
  handlers.userproximity({ near: true });
  handlers.userproximity({ near: true }); // same state: no repeat
  handlers.deviceproximity({ value: 10, max: 10 });
  stop();
  assert.deepEqual(calls, [true, false]);
});
