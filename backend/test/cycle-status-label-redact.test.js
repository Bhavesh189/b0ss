import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, toolStatus } from '../src/services/statusLabel.js';

// Labels are shown on screen and streamed as status events; the module
// promises they never carry secrets. These shapes slipped through the
// label-only redactor even though lib/redact already knew most of them.
const S = 'hunter2xyz';

test('JSON-quoted secret keys do not reach the label', () => {
  assert.ok(!redact(`{"password":"${S}"}`).includes(S));
  assert.ok(!redact(`{'api_key': '${S}'}`).includes(S));
  assert.ok(!toolStatus('web_search', { query: `{"password":"${S}"} leak` }).label.includes(S));
  assert.ok(!toolStatus('task_update', { title: `creds {"token":"${S}"}` }).label.includes(S));
});

test('bare userinfo and cookie/authorization headers are masked whole', () => {
  assert.ok(!redact(`admin:${S}@api.example.com login`).includes(S));
  assert.ok(!redact(`curl -u admin:${S} https://api.example.com`).includes(S));
  // Only the first cookie used to be masked; the rest of the header leaked.
  assert.ok(!redact(`Cookie: session=${S}; other=${S}`).includes(S));
  assert.ok(!redact(`Set-Cookie: sid=${S}; Path=/; HttpOnly`).includes(S));
  assert.ok(!redact(`Authorization: Digest username="a", response="${S}"`).includes(S));
});

test('secret URL path segments are masked, readable routes stay', () => {
  assert.ok(!redact(`https://example.com/reset/${S}`).includes(S));
  assert.ok(!toolStatus('browser_open', { url: `https://example.com/verify/${S}` }).label.includes(S));
  assert.equal(toolStatus('browser_open', { url: 'https://www.example.com/login?next=/admin' }).label, 'Browsing example.com/login');
  assert.equal(toolStatus('write_report', { title: 'IDOR in /orders' }).label, 'Writing report: IDOR in /orders');
  assert.equal(redact('checking /password/reset flow'), 'checking /password/reset flow');
});

test('ordinary labels are unchanged', () => {
  assert.equal(redact('CVE-2026-1234 exploit'), 'CVE-2026-1234 exploit');
  assert.equal(toolStatus('run_command', { command: 'nmap -sV -p- api.example.com' }).label, 'Scanning ports on api.example.com');
  assert.equal(toolStatus('web_search', { query: 'session fixation best practice' }).label, 'Searching session fixation best practice');
});
