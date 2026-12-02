import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolStatus, turnStatus, redact, clip, STATUS_LABEL_MAX } from '../src/services/statusLabel.js';

test('tool calls become short live step titles', () => {
  assert.deepEqual(toolStatus('run_command', { command: 'nmap -sV -p- api.example.com' }), { state: 'scanning', label: 'Scanning ports on api.example.com', action: 'run_command' });
  assert.equal(toolStatus('get_program_scope', { platform: 'hackerone', handle: 'acme' }).label, 'Reading HackerOne scope for acme');
  assert.equal(toolStatus('write_report', { title: 'IDOR in /orders' }).label, 'Writing report: IDOR in /orders');
  assert.equal(toolStatus('web_search', '{"query":"CVE-2026-1234 exploit"}').label, 'Searching CVE-2026-1234 exploit');
  assert.equal(toolStatus('browser_open', { url: 'https://www.example.com/login?next=/admin' }).label, 'Browsing example.com/login');
  assert.equal(toolStatus('web_search', {}).state, 'searching');
  assert.equal(turnStatus('Start a hunt on https://example.com please').label, 'Hunting on example.com');
  assert.equal(turnStatus('hello there').label, 'Thinking…');
});

test('unknown tools still get a readable title', () => {
  assert.deepEqual(toolStatus('submit_report', {}), { state: 'thinking', label: 'Submit report', action: 'submit_report' });
  assert.equal(toolStatus('', null).label, 'Working…');
  assert.equal(toolStatus('web_search', 'not json').label, 'Searching');
});

test('labels never carry secrets', () => {
  const cases = [
    toolStatus('http_fetch', { url: 'https://admin:hunter2@api.example.com/v1/users?token=abcd1234secret#x' }).label,
    toolStatus('run_command', { command: 'curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl" https://api.example.com' }).label,
    toolStatus('web_search', { query: 'leaked ghp_aaaaBBBBccccDDDDeeeeFFFF1234 key' }).label,
    toolStatus('task_update', { title: 'login with password=SuperSecret99 then test' }).label,
    toolStatus('request_vault_secret', { label: 'H1 token', value: 'sk_live_abcdefghijklmnop' }).label,
    redact('api_key: AIzaSyA1234567890abcdefghijklmnopqrstu'),
    redact('x 0123456789abcdef0123456789abcdef0123456789 y'),
  ];
  for (const label of cases) {
    for (const bad of ['hunter2', 'abcd1234secret', 'eyJhbGci', 'ghp_aaaa', 'SuperSecret99', 'sk_live', 'AIzaSy', '0123456789abcdef0123']) {
      assert.ok(!label.includes(bad), `"${label}" leaks ${bad}`);
    }
  }
  assert.equal(cases[4], 'Needs a key from you (Secure Vault)');
});

test('labels are clipped to the budget with an ellipsis', () => {
  const long = toolStatus('write_report', { title: 'Stored XSS in the profile bio field that fires on every follower page view' }).label;
  assert.ok(long.length <= STATUS_LABEL_MAX, long);
  assert.ok(long.endsWith('…'));
  assert.equal(clip('short'), 'short');
});
