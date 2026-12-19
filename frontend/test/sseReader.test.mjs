// SSE reader bounds (2026-12-19 frontend cycle): the event buffer grew
// without bound if the blank-line separator never arrived, a throwing
// onEvent left the connection downloading in the background, and a
// non-object JSON payload spread index keys / a non-string type into
// the events consumers switch on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readEventStream } from '../src/services/http/sse.js';

const encoder = new TextEncoder();

// Response-shaped stream over fixed chunks; records cancel() so tests can
// prove the connection is actually closed on failure.
function fakeResponse(chunks) {
  const state = { cancelled: false, reads: 0 };
  let index = 0;
  const body = {
    getReader: () => ({
      read: async () => {
        state.reads += 1;
        if (index >= chunks.length) return { value: undefined, done: true };
        const chunk = chunks[index];
        index += 1;
        return { value: typeof chunk === 'string' ? encoder.encode(chunk) : chunk, done: false };
      },
      cancel: async () => { state.cancelled = true; },
      releaseLock: () => {},
    }),
  };
  return { response: { body }, state };
}

test('normal stream: events, comments, CRLF, split chunks and a final unterminated event', async () => {
  const { response, state } = fakeResponse([
    ': connected\n\n',
    'event: delta\ndata: {"text":"Hel',
    'lo"}\n\n',
    'event: step\r\ndata: {"seq":2,"label":"recon"}\r\n\r\n',
    'data: {"type":"done","seq":3}',
  ]);
  const events = [];
  await readEventStream(response, (event) => events.push(event));
  assert.deepEqual(events, [
    { type: 'delta', text: 'Hello' },
    { type: 'step', seq: 2, label: 'recon' },
    { type: 'done', seq: 3 },
  ]);
  assert.equal(state.cancelled, false);
});

test('a long stream of normal events never trips the per-event cap', async () => {
  const one = `event: delta\ndata: {"text":"${'x'.repeat(90)}"}\n\n`;
  const { response } = fakeResponse(Array.from({ length: 200 }, () => one));
  let count = 0;
  await readEventStream(response, () => { count += 1; }, { maxEventChars: 200 });
  assert.equal(count, 200);
});

test('separator never arrives: buffer is capped, reader cancelled, error is coded', async () => {
  const { response, state } = fakeResponse([
    'event: delta\ndata: {"text":"',
    'x'.repeat(500),
    'y'.repeat(500),
    'z'.repeat(500),
  ]);
  const events = [];
  await assert.rejects(
    readEventStream(response, (event) => events.push(event), { maxEventChars: 200 }),
    (error) => error.code === 'stream_event_too_large',
  );
  assert.equal(events.length, 0);
  assert.equal(state.cancelled, true);
});

test('one giant complete event is refused instead of parsed', async () => {
  const { response, state } = fakeResponse([
    `event: delta\ndata: {"text":"${'x'.repeat(500)}"}\n\n`,
  ]);
  await assert.rejects(
    readEventStream(response, () => {}, { maxEventChars: 200 }),
    (error) => error.code === 'stream_event_too_large',
  );
  assert.equal(state.cancelled, true);
});

test('throwing onEvent cancels the reader and the original error wins', async () => {
  const { response, state } = fakeResponse([
    'event: delta\ndata: {"text":"hi"}\n\n',
    'event: delta\ndata: {"text":"more"}\n\n',
  ]);
  const boom = new Error('consumer boom');
  await assert.rejects(
    readEventStream(response, () => { throw boom; }),
    (error) => error === boom,
  );
  assert.equal(state.cancelled, true);
});

test('malformed payloads stay plain text events; type is always a string', async () => {
  const { response } = fakeResponse([
    'event: delta\ndata: "just a string"\n\n',
    'event: delta\ndata: [1,2,3]\n\n',
    'event: delta\ndata: null\n\n',
    'event: delta\ndata: {"type":{"evil":true},"text":"x"}\n\n',
    'event: delta\ndata: not json\n\n',
  ]);
  const events = [];
  await readEventStream(response, (event) => events.push(event));
  assert.deepEqual(events, [
    { type: 'delta', text: '"just a string"' },
    { type: 'delta', text: '[1,2,3]' },
    { type: 'delta', text: 'null' },
    { type: 'delta', text: 'x' },
    { type: 'delta', text: 'not json' },
  ]);
});

test('multi-byte character split across chunks survives, including at stream end', async () => {
  const bytes = encoder.encode('event: delta\ndata: {"text":"नमस्ते"}');
  const mid = bytes.length - 3; // inside the final multi-byte sequence area
  const { response } = fakeResponse([bytes.slice(0, mid), bytes.slice(mid)]);
  const events = [];
  await readEventStream(response, (event) => events.push(event));
  assert.deepEqual(events, [{ type: 'delta', text: 'नमस्ते' }]);
});
