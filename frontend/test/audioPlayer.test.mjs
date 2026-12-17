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
    this.duration = 0; // seconds; the test sets it, like a real <audio>
    this.currentTime = 0; // seconds played so far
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

test('positionMs: finished chunks plus the chunk playing now, per line', () => {
  FakeAudio.reset();
  const player = createAudioPlayer({ AudioImpl: FakeAudio, onPlayFailed: () => {} });
  player.enqueue('AAA', 'audio/mpeg', 'line-1');
  const first = FakeAudio.created[0];
  first.duration = 2;
  first.currentTime = 0.5;
  assert.equal(player.positionMs('line-1'), 500, 'the chunk playing now counts its played part');
  assert.equal(player.positionMs('line-2'), 0, 'another line counts nothing');
  first.end(); // 2000 ms of line-1 finished
  assert.equal(player.positionMs('line-1'), 2000);
  player.enqueue('BBB', 'audio/mpeg', 'line-1');
  const second = FakeAudio.created[1];
  second.duration = 3;
  second.currentTime = 0.25;
  assert.equal(player.positionMs('line-1'), 2250, 'finished chunks plus the new chunk');
  player.stop();
  assert.equal(player.positionMs('line-1'), 0, 'stop clears the played position');
});

test('playedMs on failure: the fallback speaks only the unplayed remainder', async () => {
  FakeAudio.reset();
  const failed = [];
  const player = createAudioPlayer({ AudioImpl: FakeAudio, onPlayFailed: (reason, info) => failed.push({ reason, ...info }) });
  player.enqueue('AAA', 'audio/mpeg', 'line-1');
  const first = FakeAudio.created[0];
  first.duration = 3;
  first.currentTime = 1.2;
  first.fail();
  assert.deepEqual(failed, [{ reason: 'audio_error', lineId: 'line-1', playedMs: 1200 }]);
});

test('playedMs on failure counts chunks of the same line that already finished', () => {
  FakeAudio.reset();
  const failed = [];
  const player = createAudioPlayer({ AudioImpl: FakeAudio, onPlayFailed: (reason, info) => failed.push({ reason, ...info }) });
  player.enqueue('AAA', 'audio/mpeg', 'line-1');
  const first = FakeAudio.created[0];
  first.duration = 2;
  first.end(); // 2000 ms of line-1 heard
  player.enqueue('BBB', 'audio/mpeg', 'line-1');
  const second = FakeAudio.created[1];
  second.duration = 3;
  second.currentTime = 0.5;
  second.fail();
  assert.deepEqual(failed, [{ reason: 'audio_error', lineId: 'line-1', playedMs: 2500 }]);
});

test('play_rejected reports playedMs from the current position', async () => {
  FakeAudio.reset();
  FakeAudio.failSrcs.add('data:audio/mpeg;base64,CCC');
  const failed = [];
  const player = createAudioPlayer({ AudioImpl: FakeAudio, onPlayFailed: (reason, info) => failed.push({ reason, ...info }) });
  player.enqueue('CCC', 'audio/mpeg', 'line-2');
  const el = FakeAudio.created[0];
  el.duration = 4;
  el.currentTime = 0.8; // set before the rejection microtask runs
  await tick();
  assert.deepEqual(failed, [{ reason: 'play_rejected', lineId: 'line-2', playedMs: 800 }]);
});

test('stream without MSE: frames join and play whole on end(), in queue order', async () => {
  FakeAudio.reset();
  const player = createAudioPlayer({ AudioImpl: FakeAudio, MediaSourceImpl: null, createObjectUrl: null });
  const session = player.enqueueStream('line-s');
  session.append(Buffer.from('hello ').toString('base64'));
  session.append(Buffer.from('world').toString('base64'));
  assert.equal(FakeAudio.created.length, 1, 'stream item holds its queue slot');
  session.end();
  const el = FakeAudio.created[0];
  assert.equal(el.src, `data:audio/mpeg;base64,${Buffer.from('hello world').toString('base64')}`);
  const idle = player.whenIdle(1000);
  el.end();
  await idle;
});

test('stream abort: queued stream never plays', async () => {
  FakeAudio.reset();
  const player = createAudioPlayer({ AudioImpl: FakeAudio, MediaSourceImpl: null, createObjectUrl: null });
  player.enqueue('AAA');
  const session = player.enqueueStream('line-x');
  session.append(Buffer.from('nope').toString('base64'));
  session.abort();
  session.end();
  FakeAudio.created[0].end();
  await player.whenIdle(1000);
  assert.equal(FakeAudio.created.length, 1, 'aborted stream created no element');
});
