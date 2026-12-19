/**
 * Cron cycle 2026-12-19 (backend): install_tool's host allow-list was
 * checked only on the first URL while fetch followed redirects anywhere
 * (any scheme), plaintext http to an allow-listed host was accepted, and
 * the 50 MB cap ran only after an unbounded arrayBuffer() read — so a
 * chunked response could balloon memory on the 1 GB VM before refusal,
 * and the "verified" file that later runs in the sandbox could have
 * come from an arbitrary or tampered-in-transit source. Registry
 * metadata fetches had no timeout or bound at all. Now: https +
 * allow-list + no embedded credentials on the first URL and every
 * redirect hop, streaming bounded reads, registry timeout + cap.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { signup } = t;
const { installTool, validateInstallUrl, MAX_REGISTRY_BYTES } = await import('../src/services/installTool.js');

test.after(() => t.teardown());

const redirect = (location) => new Response(null, { status: 302, headers: { Location: location } });
const okBytes = (text) => new Response(text, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });

test('validateInstallUrl: https allow-list only, no credentials, http only for extra-allowed hosts', () => {
  assert.equal(validateInstallUrl('https://github.com/a/b/releases/download/v1/tool').ok, true);
  assert.match(validateInstallUrl('http://github.com/a/tool').error, /must use https/);
  assert.match(validateInstallUrl('https://user:pass@github.com/a/tool').error, /embedded credentials/);
  assert.match(validateInstallUrl('https://github.com@evil.example.com/tool').error, /only allowed from/);
  assert.match(validateInstallUrl('ftp://github.com/tool').error, /must use https/);
  assert.match(validateInstallUrl('not a url').error, /not a valid URL/);
  // Tests' local stub server path stays working, explicitly opted in.
  assert.equal(validateInstallUrl('http://127.0.0.1:9999/tool', ['127.0.0.1']).ok, true);
  assert.equal(validateInstallUrl('http://127.0.0.1:9999/tool').ok, false);
});

test('plaintext http install URL is refused before any fetch', async () => {
  const u = await signup('Install Bounds Http');
  let fetched = 0;
  const res = await installTool(u.user.id, {
    url: 'http://github.com/a/tool',
    fetchFn: async () => { fetched += 1; return okBytes('x'); },
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /must use https/);
  assert.equal(fetched, 0);
});

test('redirect off the allow-list is refused and the target is never fetched', async () => {
  const u = await signup('Install Bounds Redir');
  const seen = [];
  const res = await installTool(u.user.id, {
    url: 'https://github.com/a/b/releases/download/v1/tool',
    fetchFn: async (url, opts) => {
      seen.push(String(url));
      assert.equal(opts.redirect, 'manual', 'redirects are followed by hand, never blindly');
      return redirect('https://evil.example.com/tool');
    },
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /only allowed from/);
  assert.deepEqual(seen, ['https://github.com/a/b/releases/download/v1/tool'], 'evil hop never fetched');
});

test('redirect downgrade to http and redirect loop are refused', async () => {
  const u = await signup('Install Bounds Downgrade');
  const down = await installTool(u.user.id, {
    url: 'https://github.com/a/tool',
    fetchFn: async () => redirect('http://github.com/a/tool'),
  });
  assert.equal(down.ok, false, JSON.stringify(down));
  assert.match(down.error, /must use https/);

  let hops = 0;
  const loop = await installTool(u.user.id, {
    url: 'https://github.com/a/tool',
    fetchFn: async () => { hops += 1; return redirect('https://github.com/a/tool'); },
  });
  assert.equal(loop.ok, false, JSON.stringify(loop));
  assert.match(loop.error, /redirected more than 5 times/);
  assert.equal(hops, 6, 'initial fetch + 5 followed hops, then refusal');
});

test('legit GitHub-style redirect chain to an allow-listed host still installs', async () => {
  const u = await signup('Install Bounds Chain');
  const seen = [];
  const res = await installTool(u.user.id, {
    url: 'https://github.com/a/b/releases/download/v1/chain-tool',
    fetchFn: async (url) => {
      seen.push(String(url));
      if (seen.length === 1) return redirect('https://objects.githubusercontent.com/blob/chain-tool?sig=abc');
      return okBytes('#!/bin/sh\necho chain-ok\n');
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.name, 'chain-tool');
  assert.equal(seen.length, 2);
});

test('chunked oversize body (no Content-Length) is aborted at the cap, not read whole', async () => {
  const u = await signup('Install Bounds Chunked');
  let pulls = 0;
  let cancelled = false;
  const chunk = new Uint8Array(1024 * 1024).fill(65);
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(chunk); // endless 1 MB chunks, no declared length
    },
    cancel() { cancelled = true; },
  });
  const res = await installTool(u.user.id, {
    url: 'https://github.com/a/big-tool',
    fetchFn: async () => new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }),
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /over the 50 MB install cap/);
  assert.equal(cancelled, true, 'stream cancelled as soon as the cap was passed');
  assert.ok(pulls <= 55, `stopped near the cap, pulled ${pulls} MB`);
});

test('registry metadata: redirect off-list refused, oversized body refused, timeout signal passed', async () => {
  const u = await signup('Install Bounds Registry');

  let signalSeen = null;
  const offList = await installTool(u.user.id, {
    package: 'npm:fake@1.0.0',
    fetchFn: async (url, opts) => { signalSeen = opts.signal; return redirect('https://evil.example.com/meta.json'); },
  });
  assert.equal(offList.ok, false, JSON.stringify(offList));
  assert.match(offList.error, /only allowed from/);
  assert.ok(signalSeen instanceof AbortSignal, 'registry fetch carries a timeout signal');

  let cancelled = false;
  const chunk = new Uint8Array(1024 * 1024).fill(123);
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(chunk); },
    cancel() { cancelled = true; },
  });
  const oversized = await installTool(u.user.id, {
    package: 'npm:fake@1.0.0',
    fetchFn: async () => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  assert.equal(oversized.ok, false, JSON.stringify(oversized));
  assert.match(oversized.error, new RegExp(`over the ${MAX_REGISTRY_BYTES / 1024 / 1024} MB cap`));
  assert.equal(cancelled, true);
});
