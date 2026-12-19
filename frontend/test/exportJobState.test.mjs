import assert from 'node:assert/strict';
import test from 'node:test';
import { coerceExportJob, importFileProblem, MAX_IMPORT_BYTES } from '../src/features/settings/exportJobState.js';

// Real shape: the API base carries the /v1 mount prefix, and signedUrl
// mints PUBLIC_API_URL + /exports/…, i.e. …/v1/exports/… — a fixture
// without the prefix once let a gate that rejects every real download pass.
const API = 'https://api.hackwithai.xyz/v1';
const PAGE = 'https://hackwithai.xyz/settings/data';
const ID = '66f1a2b3c4d5e6f7a8b9c0d1';
const USER = '66f1a2b3c4d5e6f7a8b9c0d2';
const SIG = 'a'.repeat(43);
const GOOD_URL = `${API}/exports/${USER}/export-1766000000000.json?exp=1766003600&sig=${SIG}`;

test('real pending and ready jobs pass through exact', () => {
  assert.deepEqual(
    coerceExportJob({ exportId: ID, status: 'pending', downloadUrl: null }, { apiBaseUrl: API, pageUrl: PAGE }),
    { exportId: ID, status: 'pending', downloadUrl: null, canPoll: true },
  );
  assert.deepEqual(
    coerceExportJob({ exportId: ID, status: 'ready', downloadUrl: GOOD_URL }, { apiBaseUrl: API, pageUrl: PAGE }),
    { exportId: ID, status: 'ready', downloadUrl: GOOD_URL, canPoll: false },
  );
  // Dev mock: ready at once with a same-origin blob, no polling needed.
  const blob = 'blob:https://hackwithai.xyz/1234-abcd';
  const mock = coerceExportJob({ exportId: 'exp_ab12cd34', status: 'ready', downloadUrl: blob }, { apiBaseUrl: '', pageUrl: PAGE });
  assert.equal(mock.status, 'ready');
  assert.equal(mock.downloadUrl, blob);
  assert.equal(mock.canPoll, false);
});

test('junk job never crashes, never polls, never downloads', () => {
  for (const raw of [null, undefined, 42, 'ready', [], { status: { x: 1 } }]) {
    const job = coerceExportJob(raw, { apiBaseUrl: API, pageUrl: PAGE });
    assert.equal(job.status, 'unknown');
    assert.equal(job.exportId, null);
    assert.equal(job.downloadUrl, null);
    assert.equal(job.canPoll, false);
  }
  // Path-like id must never reach GET /data/export/:id.
  const evil = coerceExportJob({ exportId: '../../wallet', status: 'pending', downloadUrl: GOOD_URL }, { apiBaseUrl: API, pageUrl: PAGE });
  assert.equal(evil.exportId, null);
  assert.equal(evil.canPoll, false);
  assert.equal(evil.downloadUrl, null, 'a pending job never carries a download');
});

test('failed is terminal and unknown status is not pending', () => {
  assert.equal(coerceExportJob({ exportId: ID, status: 'failed', downloadUrl: GOOD_URL }, { apiBaseUrl: API, pageUrl: PAGE }).status, 'failed');
  assert.equal(coerceExportJob({ exportId: ID, status: 'failed', downloadUrl: GOOD_URL }, { apiBaseUrl: API, pageUrl: PAGE }).downloadUrl, null);
  for (const status of ['done', 'READY', 'queued', '', 1, true]) {
    assert.equal(coerceExportJob({ exportId: ID, status }, { apiBaseUrl: API, pageUrl: PAGE }).status, 'unknown', String(status));
  }
});

test('auto-clicked download only ever points at our signed export', () => {
  const ready = (downloadUrl, opts = {}) => coerceExportJob({ exportId: ID, status: 'ready', downloadUrl }, { apiBaseUrl: API, pageUrl: PAGE, ...opts }).downloadUrl;
  assert.equal(ready(GOOD_URL), GOOD_URL);
  // Tampered / lookalike destinations are dropped, not auto-clicked.
  assert.equal(ready(`https://evil.example/v1/exports/${USER}/export-1.json?exp=1&sig=${SIG}`), null);
  assert.equal(ready(`${API}/exports/${USER}/export-1.json`), null, 'unsigned');
  assert.equal(ready(`${API}/exports/${USER}/other.json?exp=1&sig=${SIG}`), null);
  assert.equal(ready(`${API}/files/${USER}/export-1.json?exp=1&sig=${SIG}`), null);
  assert.equal(ready(`http://api.hackwithai.xyz/v1/exports/${USER}/export-1.json?exp=1&sig=${SIG}`), null, 'plain http to a remote API');
  assert.equal(ready(`https://api.hackwithai.xyz/exports/${USER}/export-1.json?exp=1&sig=${SIG}`), null, 'missing /v1 prefix is not the minted shape');
  assert.equal(ready('javascript:alert(1)'), null);
  assert.equal(ready({ href: GOOD_URL }), null);
  assert.equal(ready(`${GOOD_URL}&next=https://evil.example`), null, 'extra params');
  assert.equal(ready('blob:https://evil.example/1234'), null, 'foreign blob');
  // No API base configured: a remote signed-looking URL is not trusted.
  assert.equal(ready(GOOD_URL, { apiBaseUrl: '' }), null);
});

test('import file guard matches the backend 5 MB / text-only rule', () => {
  assert.equal(MAX_IMPORT_BYTES, 5 * 1024 * 1024);
  assert.equal(importFileProblem({ name: 'notes.json', size: 100 }), null);
  assert.equal(importFileProblem({ name: 'notes.MD', size: MAX_IMPORT_BYTES }), null);
  assert.equal(importFileProblem({ name: 'notes.txt', size: 1 }), null);
  assert.equal(importFileProblem({ name: 'notes.json', size: MAX_IMPORT_BYTES + 1 }), 'tooLarge');
  assert.equal(importFileProblem({ name: 'notes.json', size: 0 }), 'empty');
  assert.equal(importFileProblem({ name: 'payload.exe', size: 10 }), 'type');
  assert.equal(importFileProblem({ name: 'noext', size: 10 }), 'type');
  assert.equal(importFileProblem(null), 'type');
  assert.equal(importFileProblem({ name: { x: 1 }, size: 'big' }), 'type');
});
