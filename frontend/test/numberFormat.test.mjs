// Number/money formatters (2026-12-19 frontend cycle): these render
// server values straight into wallet/admin/usage screens, so junk from
// an older build or a partial payload must never crash the page or
// print NaN/Infinity/negative sizes.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fileSlug, formatBytes, initials } from '../src/utils/format.js';
import { formatMoney, formatTokens, formatUsd } from '../src/utils/tokens.js';
import { approxInCurrency } from '../src/utils/region.js';
import { formatDuration } from '../src/utils/date.js';
import { formatTokens as planFormatTokens } from '../src/features/warroom/planPanel.js';

test('formatMoney never throws and never prints NaN/Infinity', () => {
  assert.equal(formatMoney({ amount: 49900, currency: 'INR' }), '₹499');
  assert.equal(formatMoney({ amount: 49950, currency: 'inr' }), '₹499.50');
  assert.equal(formatMoney(null), '—');
  assert.equal(formatMoney(undefined), '—');
  assert.equal(formatMoney({}), '—');
  assert.equal(formatMoney({ amount: 'abc', currency: 'INR' }), '—');
  assert.equal(formatMoney({ amount: Infinity, currency: 'INR' }), '—');
  assert.equal(formatMoney({ amount: true, currency: 'INR' }), '—');
  // Unknown currency: plain amount, no invented symbol, no RangeError.
  assert.equal(formatMoney({ amount: 10000, currency: 'RUPEE!' }), '100.00');
  assert.equal(formatMoney({ amount: 10000 }), '100.00');
});

test('formatTokens/formatUsd clamp junk to zero, keep real values', () => {
  assert.equal(formatTokens(1250), '1,250');
  assert.equal(formatTokens(12500), '12.5K');
  assert.equal(formatTokens(Infinity), '0');
  assert.equal(formatTokens(-5000), '0');
  assert.equal(formatTokens(12.7), '12');
  assert.equal(formatTokens('abc'), '0');
  assert.equal(formatUsd(0.0168), '$0.0168');
  assert.equal(formatUsd(Infinity), '$0.0000');
  assert.equal(formatUsd(-0.5), '$0.0000');
  assert.equal(formatUsd('abc'), '$0.0000');
});

test('formatBytes/initials survive junk', () => {
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-5), '');
  assert.equal(formatBytes(0.5), '0 B');
  assert.equal(formatBytes('2048'), '');
  assert.equal(initials('Bhavesh Sharma'), 'BS');
  assert.equal(initials({}), '?');
  assert.equal(initials(null), '?');
  assert.equal(initials('😀 smile'), '😀S');
  // First grapheme, not first code point: the matra is part of the
  // akshar (किताब -> कि, never क), a flag stays whole, and a decomposed
  // accent stays on its letter.
  assert.equal(initials('किताब हिन्दी'), 'किहि');
  assert.equal(initials('🇮🇳 India'), '🇮🇳I');
  assert.equal(initials('Émile Zola'), 'ÉZ');
});

test('fileSlug keeps Hindi whole and never throws on junk labels', () => {
  // War Room finding download: [^a-z0-9] stripped every Hindi letter,
  // so किताब में XSS मिला downloaded as xss.md (pure Hindi: finding.md),
  // and a missing label threw on toLowerCase.
  assert.equal(fileSlug('किताब में XSS मिला', 'finding'), 'किताब-में-xss-मिला');
  assert.equal(fileSlug('Stored XSS (admin!)'), 'stored-xss-admin');
  assert.equal(fileSlug(undefined, 'finding'), 'finding');
  assert.equal(fileSlug(null, 'finding'), 'finding');
  assert.equal(fileSlug('!!!', 'finding'), 'finding');
  assert.equal(fileSlug('  --a--  '), 'a');
  // Long labels cap grapheme-safely: no lone surrogate, no dangling
  // hyphen, no matra-less akshar at the cut.
  const capped = fileSlug(`${'किताब '.repeat(40)}end`, 'finding');
  assert.ok(capped.length <= 80, capped);
  assert.ok(!capped.endsWith('-'), capped);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(capped), capped);
});

test('approxInCurrency returns null for junk instead of $NaN/$∞', () => {
  const fx = { rates: { USD: 0.01 } };
  assert.equal(approxInCurrency(10000, 'USD', fx), '$1.00');
  assert.equal(approxInCurrency(10000, 'USD', { rates: { USD: 'abc' } }), null);
  assert.equal(approxInCurrency(10000, 'USD', { rates: { USD: Infinity } }), null);
  assert.equal(approxInCurrency(10000, 'USD', { rates: { USD: -1 } }), null);
  assert.equal(approxInCurrency(-10000, 'USD', fx), null);
  assert.equal(approxInCurrency(NaN, 'USD', fx), null);
  assert.equal(approxInCurrency(10000, 'US!', { rates: { 'US!': 0.01 } }), null);
});


test('compact numbers promote at the rounding boundary, never 1024 KB / 1000K', () => {
  assert.equal(formatBytes(1048575), '1.0 MB');
  assert.equal(formatBytes(1073741823), '1.0 GB');
  assert.equal(formatTokens(999500), '1M');
  assert.equal(formatTokens(999999), '1M');
  assert.equal(formatTokens(999999999), '1B');
  assert.equal(planFormatTokens(999950), '1.00M');
  assert.equal(planFormatTokens(999999), '1.00M');
});

test('plan-panel tokens and call duration clamp junk instead of printing it', () => {
  assert.equal(planFormatTokens(Infinity), '0');
  assert.equal(planFormatTokens(-5), '0');
  assert.equal(planFormatTokens(999.9), '999');
  assert.equal(formatDuration(59.9), '00:59');
  assert.equal(formatDuration(3600), '60:00');
  assert.equal(formatDuration(-5), '00:00');
  assert.equal(formatDuration(NaN), '00:00');
  assert.equal(formatDuration(Infinity), '00:00');
});
