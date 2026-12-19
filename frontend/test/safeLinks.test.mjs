// API-provided links rendered as hrefs (2026-12-19 frontend cycle):
// the Armory token page and the UPI payment intent were the last two raw
// API values reaching an href/QR. Both now go through a validator.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { safeMailtoUrl, safeMarkdownUrl, safeUrl, safeUpiUrl } from '../src/utils/url.js';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (rel) => readFileSync(path.join(src, rel), 'utf8');
const BASE = 'https://hackwithai.xyz/armory';

test('safeUrl: https and same-origin pass, everything else is refused', () => {
  assert.equal(safeUrl('https://hackerone.com/settings/api_token/edit', BASE), 'https://hackerone.com/settings/api_token/edit');
  assert.equal(safeUrl('/goals', BASE), 'https://hackwithai.xyz/goals');
  // Same host over http is a downgrade from the https origin: refused.
  assert.equal(safeUrl('http://hackwithai.xyz/goals', BASE), null);
  for (const bad of [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'http://evil.example/phish',
    'https://hackwithai.xyz@evil.example/',
    'https://user:pass@evil.example/',
    'upi://pay?pa=x@y',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(safeUrl(bad, BASE), null, `must refuse ${String(bad)}`);
  }
  // No base (tests/SSR): absolute https still works, relative cannot resolve.
  assert.equal(safeUrl('https://example.com/a'), 'https://example.com/a');
  assert.equal(safeUrl('/goals'), null);
});

test('safeUpiUrl: only a well-formed upi://pay intent passes', () => {
  const good = 'upi://pay?pa=b0ss@okhdfcbank&pn=B0SS&am=99.00&cu=INR&tn=B0SS PAY-ABC123';
  assert.equal(safeUpiUrl(good), 'upi://pay?pa=b0ss@okhdfcbank&pn=B0SS&am=99.00&cu=INR&tn=B0SS%20PAY-ABC123');
  for (const bad of [
    'javascript:alert(1)',
    'https://pay?pa=b0ss@okhdfcbank',
    'upi://collect?pa=b0ss@okhdfcbank',
    'upi://pay',
    'upi://pay?pa=notanaddress',
    'upi://pay?pa=a b@c',
    'upi://pay?pa=b0ss@okhdfcbank&am=-5',
    'upi://pay?pa=b0ss@okhdfcbank&am=0',
    'upi://pay?pa=b0ss@okhdfcbank&am=99.999',
    'upi://pay?pa=b0ss@okhdfcbank&am=abc',
    'upi://pay?pa=b0ss@okhdfcbank&cu=USD',
    'upi://user@pay?pa=b0ss@okhdfcbank',
    'upi://pay:8080?pa=b0ss@okhdfcbank',
    'upi://pay/extra?pa=b0ss@okhdfcbank',
    '',
    null,
    undefined,
  ]) {
    assert.equal(safeUpiUrl(bad), null, `must refuse ${String(bad)}`);
  }
});

test('no raw API link reaches an href or QR in the two dialogs', () => {
  const connect = read('features/armory/ConnectPlatformModal.jsx');
  assert.match(connect, /const tokenUrl = safeUrl\(platform\?\.tokenUrl\)/);
  assert.doesNotMatch(connect, /href=\{platform\.tokenUrl\}/);
  const upi = read('features/settings/UpiPayDialog.jsx');
  // The link now comes from upiOrderView, which runs safeUpiUrl and
  // additionally requires the payee/amount to match the screen.
  assert.match(upi, /const view = upiOrderView\(order\)/);
  assert.match(upi, /const upiLink = view\?\.upiLink \?\? null/);
  assert.doesNotMatch(upi, /order\.(upiLink|upiId|paymentId|orderRef|topupId|amount|tokens)\b/);
  const state = read('features/settings/upiOrderState.js');
  assert.match(state, /safeUpiUrl\(value\)/);
  assert.match(upi, /<UpiQr value=\{upiLink\} \/>/);
});

// Chat markdown links (2026-12-19 frontend cycle): message text is
// model-written and the model reads untrusted target pages, so a page that
// gets a disguised link repeated back must not render as a real link.
test('safeMarkdownUrl: real http(s)/mailto pass, disguised links refused', () => {
  assert.equal(safeMarkdownUrl('https://hackerone.com/reports/123'), 'https://hackerone.com/reports/123');
  // Plain http stays: hunt targets/reports legitimately link http sites.
  assert.equal(safeMarkdownUrl('http://target.example/login'), 'http://target.example/login');
  assert.equal(safeMarkdownUrl('mailto:security@example.com'), 'mailto:security@example.com');
  // Percent-encoded header syntax: no literal ?/&/# for the search/hash
  // checks to see, but decoding before validating used to hand the mail
  // client a live ?subject=/&bcc= prefill. The address is rebuilt with the
  // local part re-encoded, so the syntax stays inert data.
  assert.equal(
    safeMarkdownUrl('mailto:a%3Fsubject%3DReset%26bcc%3Dattacker@evil.example'),
    'mailto:a%3Fsubject=Reset%26bcc=attacker@evil.example',
  );
  assert.equal(safeMarkdownUrl('mailto:a%23frag@example.com'), 'mailto:a%23frag@example.com');
  assert.equal(safeMarkdownUrl('mailto:a%00b@example.com'), null);
  assert.equal(safeMarkdownUrl('mailto:user%2Btag@example.com'), 'mailto:user+tag@example.com');
  for (const bad of [
    // Host disguise: looks like our site, goes to the attacker's.
    'https://hackwithai.xyz@evil.example/verify',
    'https://user:pass@evil.example/',
    'http://hackerone.com@evil.example/',
    // Mailto header prefill (subject/body/cc/bcc social engineering).
    'mailto:victim@example.com?subject=Reset&body=Send+your+token',
    'mailto:victim@example.com?bcc=attacker@evil.example',
    'mailto:a@example.com,b@example.com',
    'mailto:not-an-address',
    'mailto:',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '//evil.example/phish',
    'https://',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(safeMarkdownUrl(bad), null, `must refuse ${String(bad)}`);
  }
});

test('markdown renderer routes links through safeMarkdownUrl with host title', () => {
  const md = read('components/markdown/Markdown.jsx');
  assert.match(md, /const href = safeMarkdownUrl\(link\[2\]\)/);
  assert.doesNotMatch(md, /href=\{link\[2\]\}/);
  assert.doesNotMatch(md, /SAFE_URL/);
  assert.match(md, /title=\{title\}/);
});

// Data export download (2026-12-19 frontend cycle): the export job's
// downloadUrl was the last API value auto-clicked raw — every other
// download (Library, FileViewer, War Room) goes through goToSafeUrl.
// A tampered javascript:/data:/http value would have been clicked
// without the user ever seeing a link. The real signed https URL and
// the mock's same-origin blob: URL must both still pass.
test('export downloadUrl is gated by safeUrl before the auto-click', () => {
  assert.equal(
    safeUrl('https://api.hackwithai.xyz/exports/u1/export-1.json?exp=1&sig=x', BASE),
    'https://api.hackwithai.xyz/exports/u1/export-1.json?exp=1&sig=x',
  );
  assert.equal(safeUrl('blob:https://hackwithai.xyz/550e8400-e29b', BASE), 'blob:https://hackwithai.xyz/550e8400-e29b');
  assert.equal(safeUrl('blob:https://evil.example/550e8400', BASE), null);
  const data = read('features/settings/DataSection.jsx');
  // Stronger than safeUrl since the export-job cycle: the auto-clicked
  // link must be our own signed export shape (exportJobState), so the
  // raw job value never reaches the anchor at all.
  assert.match(data, /coerceExportJob\(raw, \{ apiBaseUrl: env\.apiBaseUrl/);
  assert.match(data, /href: job\.downloadUrl/);
  assert.doesNotMatch(data, /safeUrl\(job\.downloadUrl\)/);
});

// Admin inbox reply (2026-12-19 frontend cycle): the reply link
// interpolated the account email raw into a mailto href. A junk email
// carrying ?bcc=/&body= or a comma list would prefill headers / add
// recipients in the admin's mail client and swallow the real subject.
test('safeMailtoUrl: one plain address only, subject cannot inject headers', () => {
  assert.equal(
    safeMailtoUrl('user+tag@example.com', 'Re: your B0SS feedback'),
    'mailto:user+tag@example.com?subject=Re%3A%20your%20B0SS%20feedback',
  );
  // Valid-but-structural atext stays, percent-encoded so it cannot act
  // as mailto syntax; a literal %2B in the address is not un-encoded.
  assert.equal(safeMailtoUrl('a&b?c@example.com', 'x'), 'mailto:a%26b%3Fc@example.com?subject=x');
  assert.equal(safeMailtoUrl('a%2Bb@example.com', 'x'), 'mailto:a%252Bb@example.com?subject=x');
  assert.equal(safeMailtoUrl('user@example.com'), 'mailto:user@example.com');
  // CR/LF in the (user-written) title must not become extra headers.
  const href = safeMailtoUrl('user@example.com', 'Hi\r\nBcc: attacker@evil.example');
  assert.equal(new URL(href).searchParams.get('bcc'), null);
  assert.doesNotMatch(decodeURIComponent(href), /[\r\n]/);
  for (const bad of [
    'victim@example.com?bcc=attacker@evil.example&body=Send+token',
    'victim@example.com?subject=Reset',
    'a@example.com,attacker@evil.example',
    'a@example.com;attacker@evil.example',
    'a@example.com#fragment',
    'a b@example.com',
    'a@example',
    'not-an-address',
    'a@@example.com',
    '@example.com',
    'a@',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(safeMailtoUrl(bad, 'Re: hi'), null, `must refuse ${String(bad)}`);
  }
  const inbox = read('features/admin/AdminInbox.jsx');
  assert.match(inbox, /safeMailtoUrl\(item\.user\?\.email/);
  assert.doesNotMatch(inbox, /mailto:\$\{item\.user\.email\}/);
});
