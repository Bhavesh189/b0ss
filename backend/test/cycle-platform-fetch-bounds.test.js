/**
 * Cron cycle 2026-12-19 (backend): platformFetch (HackerOne/Bugcrowd sync
 * + report submission) read the reply with unbounded res.text() /
 * res.json() inside a 20 s timeout — a misbehaving platform endpoint
 * could balloon the 1 GB VM (repro: a 20 MB JSON body was parsed whole).
 * Now: success bodies are capped at PLATFORM_MAX_BYTES (16 MiB, generous
 * for a 100-program page with policy text), error details at 256 KiB,
 * over-cap reads cancel the stream and surface as platform_unreachable /
 * a null detail with the status kept, and 429/401/error bodies are
 * cancelled instead of holding the socket into the retry.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const armory = await import('../src/services/armory.js');
const { readBoundedJson, readBoundedText } = await import('../src/lib/boundedBody.js');

const jsonReply = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});
const BASE = 'https://api.example.com';

test('platformFetch: normal JSON reply passes through', async () => {
  armory.setPlatformFetch(async () => jsonReply({ data: [{ id: 1 }] }));
  try {
    assert.deepEqual(await armory.platformFetch(BASE, 'hackers/programs', { retries: 0 }), { data: [{ id: 1 }] });
  } finally { armory.setPlatformFetch(null); }
});

test('platformFetch: oversized success body is refused, not parsed whole', async () => {
  const big = JSON.stringify({ data: 'x'.repeat(armory.PLATFORM_MAX_BYTES + 1024) });
  armory.setPlatformFetch(async () => new Response(big, { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    await assert.rejects(
      armory.platformFetch(BASE, 'hackers/programs', { retries: 0 }),
      (err) => err.code === 'platform_unreachable',
    );
  } finally { armory.setPlatformFetch(null); }
});

test('platformFetch: declared content-length over cap is refused before reading', async () => {
  armory.setPlatformFetch(async () => new Response('{"data":[]}', {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(armory.PLATFORM_MAX_BYTES + 1) },
  }));
  try {
    await assert.rejects(
      armory.platformFetch(BASE, 'hackers/programs', { retries: 0 }),
      (err) => err.code === 'platform_unreachable',
    );
  } finally { armory.setPlatformFetch(null); }
});

test('platformFetch: oversized error detail becomes null, status is kept', async () => {
  const big = JSON.stringify({ errors: ['x'.repeat(300 * 1024)] });
  armory.setPlatformFetch(async () => new Response(big, { status: 422, headers: { 'Content-Type': 'application/json' } }));
  try {
    const out = await armory.platformFetch(BASE, 'hackers/reports', { retries: 0, method: 'POST', body: {}, returnErrors: true });
    assert.equal(out.__error, true);
    assert.equal(out.status, 422);
    assert.equal(out.detail, null);
  } finally { armory.setPlatformFetch(null); }
});

test('platformFetch: small error detail still reaches the user', async () => {
  armory.setPlatformFetch(async () => jsonReply({ errors: [{ detail: 'title too short' }] }, 422));
  try {
    const out = await armory.platformFetch(BASE, 'hackers/reports', { retries: 0, method: 'POST', body: {}, returnErrors: true });
    assert.equal(out.detail.errors[0].detail, 'title too short');
  } finally { armory.setPlatformFetch(null); }
});

test('boundedBody: chunked stream crossing the cap mid-flight returns null', async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"a":"'));
      controller.enqueue(new TextEncoder().encode('x'.repeat(5000)));
      controller.enqueue(new TextEncoder().encode('"}'));
      controller.close();
    },
  });
  assert.equal(await readBoundedText(new Response(stream), 1024), null);
  assert.deepEqual(await readBoundedJson(jsonReply({ a: 1 }), 1024), { a: 1 });
  assert.equal(await readBoundedJson(new Response('not json'), 1024), null);
  assert.equal(await readBoundedText(null, 1024), null);
});
