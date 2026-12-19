/**
 * Hunt SSE resume cursor: an `after` seq ahead of the log (stale client
 * from another chat, seq reset, or a huge digit string that Number()
 * turns into Infinity) used to replay nothing and then swallow every
 * live event too — tail dedupe compared real seqs against the future
 * cursor, so a running hunt streamed only pings. The user-events stream
 * already clamps its cursor to the latest seq; the hunt stream must too.
 * Filesystem only; no Mongo, no live AI, no hunts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-stream-after-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const { appendEvent, clampAfterSeq } = await import('../src/storage/eventLog.js');
const { streamHuntEvents } = await import('../src/services/agent.js');

const USER = '0123456789abcdef01234567';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeRes() {
  const res = new EventEmitter();
  res.chunks = [];
  res.writableEnded = false;
  res.writeHead = () => {};
  res.flushHeaders = () => {};
  res.write = (chunk) => { res.chunks.push(String(chunk)); return true; };
  res.end = () => { res.writableEnded = true; };
  res.text = () => res.chunks.join('');
  return res;
}

test('clampAfterSeq: future/Infinity cursors land on latest, junk on 0', () => {
  assert.equal(clampAfterSeq(999999, 3), 3);
  assert.equal(clampAfterSeq(Infinity, 3), 3);
  assert.equal(clampAfterSeq(Number('9'.repeat(400)), 3), 3);
  assert.equal(clampAfterSeq(2, 3), 2);
  assert.equal(clampAfterSeq(0, 3), 0);
  assert.equal(clampAfterSeq(-5, 3), 0);
  assert.equal(clampAfterSeq(NaN, 3), 0);
  assert.equal(clampAfterSeq(2.9, 3), 2);
  assert.equal(clampAfterSeq(5, 0), 0);
  assert.equal(clampAfterSeq(undefined, 3), 0);
});

test('stream: after ahead of log still receives the next live event', async () => {
  const chatId = 'stream-after-future';
  await appendEvent(USER, chatId, 'status', { n: 1 });
  await appendEvent(USER, chatId, 'status', { n: 2 });
  const res = fakeRes();
  streamHuntEvents(USER, chatId, 999999, res);
  await sleep(300);
  await appendEvent(USER, chatId, 'status', { n: 3 });
  await sleep(600);
  res.emit('close');
  assert.match(res.text(), /"n":3/, 'live event after a future cursor must be delivered');
});

test('stream: Infinity after still receives the next live event', async () => {
  const chatId = 'stream-after-infinity';
  await appendEvent(USER, chatId, 'status', { n: 1 });
  const res = fakeRes();
  streamHuntEvents(USER, chatId, Infinity, res);
  await sleep(300);
  await appendEvent(USER, chatId, 'done', { n: 2 });
  await sleep(600);
  res.emit('close');
  assert.match(res.text(), /"n":2/, 'live event after an Infinity cursor must be delivered');
});

test('stream: normal after replays only newer events, no duplicates', async () => {
  const chatId = 'stream-after-normal';
  await appendEvent(USER, chatId, 'status', { n: 1 });
  await appendEvent(USER, chatId, 'status', { n: 2 });
  const res = fakeRes();
  streamHuntEvents(USER, chatId, 1, res);
  await sleep(400);
  await appendEvent(USER, chatId, 'status', { n: 3 });
  await sleep(600);
  res.emit('close');
  const text = res.text();
  assert.doesNotMatch(text, /"n":1/);
  assert.equal((text.match(/"n":2/g) ?? []).length, 1);
  assert.equal((text.match(/"n":3/g) ?? []).length, 1);
});
