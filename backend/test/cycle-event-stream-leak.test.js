/**
 * User-events SSE stream slots must never leak.
 *
 * streamUserEvents counted the open stream first, then awaited Mongo,
 * and only registered the close cleanup afterwards. Two leaks:
 *  - a DB error during setup threw with the slot still counted, so 8
 *    failed opens locked the user out with 429 until restart;
 *  - a client that disconnected during setup emitted 'close' before
 *    any listener existed, leaking the slot plus the poll/heartbeat
 *    intervals for the life of the process.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { streamUserEvents, publishUserEvent } = await import('../src/services/userEvents.js');

const USER = '0123456789abcdef01234567';

function fakeRes({ closeOnWriteHead = false } = {}) {
  const res = new EventEmitter();
  res.writableEnded = false;
  res.statusCode = null;
  res.frames = [];
  res.writeHead = (code) => {
    res.statusCode = code;
    if (closeOnWriteHead) res.emit('close');
    return res;
  };
  res.write = (chunk) => {
    res.frames.push(String(chunk));
    return true;
  };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = () => res;
  return res;
}

test('failed stream opens do not leak slots (no permanent 429)', async () => {
  // A non-ObjectId userId makes the setup Mongo read throw, standing in
  // for any transient DB error during stream setup.
  for (let i = 0; i < 10; i += 1) {
    const res = fakeRes();
    await assert.rejects(() => streamUserEvents('not-an-object-id', null, res), undefined, `open ${i}`);
    assert.notEqual(res.statusCode, 429, `open ${i} must not be rate-limited by leaked slots`);
  }
});

test('disconnect during setup frees the slot', async () => {
  for (let i = 0; i < 10; i += 1) {
    const res = fakeRes({ closeOnWriteHead: true });
    await streamUserEvents(USER, null, res);
    assert.notEqual(res.statusCode, 429, `open ${i} must not be rate-limited by leaked slots`);
  }
});

test('a normal stream still opens, says hello, and frees its slot on close', async () => {
  await publishUserEvent(USER, 'chat_created', { chatId: 'x' });
  const res = fakeRes();
  await streamUserEvents(USER, null, res);
  assert.equal(res.statusCode, 200);
  assert.ok(res.frames.join('').includes('event: hello'), 'hello frame sent');
  res.emit('close');
  // Slot freed: opening again works (and is not the 429 path).
  const res2 = fakeRes();
  await streamUserEvents(USER, null, res2);
  assert.equal(res2.statusCode, 200);
  res2.emit('close');
});

test.after(async () => {
  await t.teardown();
});
