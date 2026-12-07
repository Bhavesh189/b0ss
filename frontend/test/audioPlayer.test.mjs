// Server-audio playback failures (the call where B0SS's reply was generated
// but never heard): a play() rejection or an audio `error` must report the
// failure before any idle waiter resolves, drop the chunk, and drain the
// queue to the next chunk.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioPlayer } from '../src/features/call/audioPlayer.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// Stand-in for the browser's Audio: the test decides per src whether play()
// rejects, and fires onended / onerror on demand.
class FakeAudio {
  static created = [];
  static failSrcs = new Set();
  static reset() {
    FakeAudio.created = [];
    FakeAudio.failSrcs = new Set();
  }
  constructor(src) {
    this.src = src;
    this.muted = false;
    this.paused = false;
    FakeAudio.created.push(this);
  }
  play() {
    return FakeAudio.failSrcs.has(this.src) ? Promise.reject(new Error('play failed')) : Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  end() {
    this.onended?.();
  }
  fail() {
    this.onerror?.();
  }
}

test('play() rejection calls onPlayFailed once and the queue drains to the next chunk', async () => {
  FakeAudio.reset();
  FakeAudio.failSrcs.add('data:audio/mpeg;base64,AAA');
  const failed = [];
  const player = createAudioPlayer({ AudioImpl: FakeAudio, onPlayFailed: (reason) => failed.push(reason) });
  player.enqueue('AAA');
  player.enqueue('BBB');
  await tick(); // the rejection handler runs as a microtask
  assert.deepEqual(failed, ['play_rejected']);
  assert.equal(FakeAudio.created.length, 2, 'the next chunk starts after the failed one');
  assert.equal(FakeAudio.created[1].src, 'data:audio/mpeg;base64,BBB');
  // The rest of the queue still plays through and the player goes idle
  const idle = player.whenIdle(1000);
  FakeAudio.created[1].end();
  await idle;
});

test('an error event calls onPlayFailed once and the queue drains to the next chunk', async () => {
  FakeAudio.reset();
  const failed = [];
  const player = createAudioPlayer({ AudioImpl: FakeAudio, onPlayFailed: (reason) => failed.push(reason) });
  player.enqueue('AAA');
  player.enqueue('BBB');
  FakeAudio.created[0].fail();
  assert.deepEqual(failed, ['audio_error']);
  assert.equal(FakeAudio.created.length, 2, 'the next chunk starts after the failed one');
  assert.equal(FakeAudio.created[1].src, 'data:audio/mpeg;base64,BBB');
  const idle = player.whenIdle(1000);
  FakeAudio.created[1].end();
  await idle;
});

test('normal play ends with onended and whenIdle resolves', async () => {
  FakeAudio.reset();
  const failed = [];
  const player = createAudioPlayer({ AudioImpl: FakeAudio, onPlayFailed: (reason) => failed.push(reason) });
  player.enqueue('AAA');
  const idle = player.whenIdle(1000);
  FakeAudio.created[0].end();
  // Resolves because the chunk ended, not because the 1000 ms timeout fired
  assert.equal(await Promise.race([idle.then(() => 'idle'), tick().then(() => 'tick')]), 'idle');
  assert.deepEqual(failed, []);
});

test('onPlayFailed runs before idle waiters resolve', async () => {
  FakeAudio.reset();
  FakeAudio.failSrcs.add('data:audio/mpeg;base64,AAA');
  const order = [];
  const player = createAudioPlayer({ AudioImpl: FakeAudio, onPlayFailed: () => order.push('failed') });
  player.enqueue('AAA');
  const idle = player.whenIdle(1000);
  idle.then(() => order.push('idle'));
  await tick();
  // The caller switches the line to the device voice inside onPlayFailed;
  // only then may the idle waiter resolve (so endAudioLineWhenPlayed's
  // speaking.kind guard sees 'device', not 'audio').
  assert.deepEqual(order, ['failed', 'idle']);
});
