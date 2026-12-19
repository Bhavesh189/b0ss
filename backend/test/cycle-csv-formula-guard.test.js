/**
 * Cron cycle 2026-12-19 (backend): the two admin CSV exports each had
 * their own formula-injection guard, and both only checked the very
 * first character — " =cmd|..." (leading space, which Sheets/LibreOffice
 * trim on import) walked straight past. The usage export also failed
 * to quote a bare \r, so a crafted name could split rows, and both
 * guards turned plain negative numbers into text, silently breaking
 * spreadsheet sums over the balance column. Now one shared guard in
 * lib/csv.js: whitespace/invisible/full-width leads are checked, plain
 * signed numbers stay numeric, \r forces quoting.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { csvCell, neutraliseCsvFormula } from '../src/lib/csv.js';

test('classic formula leads are neutralised', () => {
  for (const payload of [
    '=HYPERLINK("http://x")',
    '+2+2+cmd|\' /C calc\'!A0',
    '-2+3+cmd|\' /C calc\'!A0',
    '@SUM(1+1)',
    '|5+5|cmd|\' /C calc\'!A0',
    '%HYPERLINK("http://x")',
    '\t=1+1',
    '\r=1+1',
  ]) {
    assert.equal(neutraliseCsvFormula(payload), `'${payload}`, payload);
  }
});

test('leading whitespace / invisible characters do not bypass the guard', () => {
  for (const payload of [
    ' =1+1',
    '   +cmd|\' /C calc\'!A0',
    ' \t -2+3',
    '\n=1+1',
    '\v=1+1',
    '\f=1+1',
    '\u00a0=1+1', // NBSP
    '\u2003=1+1', // em space
    '\u2028=1+1', // line separator
    '\u3000=1+1', // ideographic space
    '\ufeff=1+1', // BOM
    '\u200b=1+1', // zero-width space
    '\u200d@SUM(1+1)', // zero-width joiner
    ' \u00a0\t=HYPERLINK("http://x")',
  ]) {
    assert.equal(neutraliseCsvFormula(payload), `'${payload}`, JSON.stringify(payload));
  }
});

test('full-width formula lookalikes are neutralised', () => {
  for (const payload of ['\uff1d1+1', '\uff0b1+1', '\uff0d1+1', '\uff20SUM(1+1)', ' \uff1d1+1']) {
    assert.equal(neutraliseCsvFormula(payload), `'${payload}`, JSON.stringify(payload));
  }
});

test('plain signed numbers stay numeric (sums keep working)', () => {
  for (const n of ['-250', '+1', '-1.5', '+0.0183', '-1.5e3', '+.5', '42', '0', ' -5', '-0']) {
    assert.equal(neutraliseCsvFormula(n), n, n);
  }
  // Number-shaped prefixes with operators after them are still formulas.
  for (const payload of ['-1+1', '+1+cmd', '-1;cmd', '+91 98765 43210', '-2026-12-19', '+1e', '-.']) {
    assert.equal(neutraliseCsvFormula(payload), `'${payload}`, payload);
  }
});

test('ordinary text is untouched', () => {
  for (const s of ['Bhavesh Sharma', 'user@example.com', 'a=b', 'hello @world', '', ' ', "'=already text", 'C:\\path']) {
    assert.equal(neutraliseCsvFormula(s), s, JSON.stringify(s));
  }
});

test('csvCell quotes, doubles quotes, and guards', () => {
  assert.equal(csvCell(null), '""');
  assert.equal(csvCell(undefined), '""');
  assert.equal(csvCell(0), '"0"');
  assert.equal(csvCell(-250), '"-250"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell(' =1+1'), `"' =1+1"`);
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('a\rb'), '"a\rb"');
  assert.equal(csvCell('a\nb'), '"a\nb"');
});
