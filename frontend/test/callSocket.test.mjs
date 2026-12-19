// Call socket queue bounds (2026-12-19 frontend cycle): the CONNECTING
// queue was unbounded — a socket stuck connecting buffered recorder audio
// forever and replayed stale speech on open. Auth (first queued frame)
// must survive any flood, and non-object JSON frames must not crash the
// caller on message.type.
import assert from 'node:assert/strict';
import test from 'node:test';
import { openSocket } from '../src/services/http/socket.js';

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static last = null;

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.sent = [];
    this.listeners = new Map();
    FakeWebSocket.last = this;
  }

  addEventListener(type, fn) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  emit(type, event = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open');
  }

  send(payload) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

const RealWebSocket = globalThis.WebSocket;
globalThis.WebSocket = FakeWebSocket;
test.after(() => {
  globalThis.WebSocket = RealWebSocket;
});

test('normal path: auth queued while connecting flushes first on open, then live sends go straight out', () => {
  const socket = openSocket('wss://example.test/call', {});
  const wire = FakeWebSocket.last;
  socket.send({ type: 'auth', token: 't' });
  socket.sendBinary(new Uint8Array([1, 2, 3]));
  assert.deepEqual(wire.sent, []);
  wire.open();
  assert.equal(JSON.parse(wire.sent[0]).type, 'auth');
  assert.deepEqual([...wire.sent[1]], [1, 2, 3]);
  socket.send({ type: 'mute', muted: true });
  assert.equal(JSON.parse(wire.sent[2]).type, 'mute');
  assert.equal(socket.isOpen, true);
});

test('audio flood while connecting is capped and never evicts auth or control frames', () => {
  const socket = openSocket('wss://example.test/call', {});
  const wire = FakeWebSocket.last;
  socket.send({ type: 'auth', token: 't' });
  for (let i = 0; i < 500; i += 1) socket.sendBinary(new Uint8Array([i % 256]));
  socket.send({ type: 'mute', muted: false });
  wire.open();
  const json = wire.sent.filter((p) => typeof p === 'string').map((p) => JSON.parse(p).type);
  const binary = wire.sent.filter((p) => typeof p !== 'string');
  assert.deepEqual(json, ['auth', 'mute']);
  assert.equal(binary.length, 80); // cap, prefix kept contiguous from chunk 0
  assert.equal(binary[0][0], 0);
  assert.equal(binary[79][0], 79);
});

test('oversized queued audio is bounded by bytes, not just count', () => {
  const socket = openSocket('wss://example.test/call', {});
  const wire = FakeWebSocket.last;
  socket.send({ type: 'auth', token: 't' });
  const chunk = new Uint8Array(1024 * 1024); // 1 MB each
  for (let i = 0; i < 10; i += 1) socket.sendBinary(chunk);
  wire.open();
  const binary = wire.sent.filter((p) => typeof p !== 'string');
  assert.equal(binary.length, 4); // 4 MB cap
});

test('stale queued audio is dropped whole on open; auth still goes out', () => {
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    const socket = openSocket('wss://example.test/call', {});
    const wire = FakeWebSocket.last;
    socket.send({ type: 'auth', token: 't' });
    socket.sendBinary(new Uint8Array([9])); // header chunk
    socket.sendBinary(new Uint8Array([8]));
    now += 21_000; // connection took 21 s: speech is stale
    wire.open();
    assert.deepEqual(wire.sent.map((p) => (typeof p === 'string' ? JSON.parse(p).type : 'binary')), ['auth']);
  } finally {
    Date.now = realNow;
  }
});

test('JSON flood drops oldest control frames but never the first (auth)', () => {
  const socket = openSocket('wss://example.test/call', {});
  const wire = FakeWebSocket.last;
  socket.send({ type: 'auth', token: 't' });
  for (let i = 0; i < 300; i += 1) socket.send({ type: 'call_timing', i });
  wire.open();
  const frames = wire.sent.map((p) => JSON.parse(p));
  assert.equal(frames.length, 128);
  assert.equal(frames[0].type, 'auth');
  assert.equal(frames.at(-1).i, 299); // newest kept
});

test('close while connecting: nothing queued is flushed afterwards', () => {
  const socket = openSocket('wss://example.test/call', {});
  const wire = FakeWebSocket.last;
  socket.send({ type: 'auth', token: 't' });
  socket.sendBinary(new Uint8Array([1]));
  socket.close();
  socket.send({ type: 'text', text: 'late' });
  wire.open(); // even if an open somehow raced the close
  assert.deepEqual(wire.sent, []);
});

test('open but stalled: audio drops past the buffered cap, control frames still go', () => {
  const socket = openSocket('wss://example.test/call', {});
  const wire = FakeWebSocket.last;
  wire.open();
  wire.bufferedAmount = 5 * 1024 * 1024;
  socket.sendBinary(new Uint8Array([1]));
  socket.send({ type: 'barge_in' });
  assert.deepEqual(wire.sent.map((p) => (typeof p === 'string' ? JSON.parse(p).type : 'binary')), ['barge_in']);
  wire.bufferedAmount = 0;
  socket.sendBinary(new Uint8Array([2]));
  assert.equal(wire.sent.length, 2);
});

test('malformed incoming frames become text, never crash the caller shape', () => {
  const received = [];
  openSocket('wss://example.test/call', { onMessage: (m) => received.push(m) });
  const wire = FakeWebSocket.last;
  wire.open();
  for (const data of ['null', '42', '["x"]', '"str"', 'not json', '{"type":"caption","text":"hi"}']) {
    wire.emit('message', { data });
  }
  wire.emit('message', { data: new ArrayBuffer(4) });
  assert.deepEqual(received.slice(0, 5), [
    { type: 'text', text: 'null' },
    { type: 'text', text: '42' },
    { type: 'text', text: '["x"]' },
    { type: 'text', text: '"str"' },
    { type: 'text', text: 'not json' },
  ]);
  assert.deepEqual(received[5], { type: 'caption', text: 'hi' });
  assert.equal(received[6].type, 'binary');
});
