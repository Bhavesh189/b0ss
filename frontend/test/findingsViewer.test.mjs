// Findings viewer: CVSS vector helpers, draft report markdown, findings
// REST client shapes, and the War Room i18n keys the tab needs.
// No network, no demo data — pure functions and a stubbed http client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CVSS_METRICS, looseParseVector, parsePartialVector, setMetricInVector, draftReportMarkdown } from '../src/features/findings/cvss.js';
import { createFindingsApi } from '../src/services/rest/findings.js';
import en from '../src/i18n/en.js';

const FULL = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H';

test('looseParseVector: a complete vector parses, anything short does not', () => {
  assert.deepEqual(looseParseVector(FULL), { AV: 'N', AC: 'L', PR: 'N', UI: 'N', S: 'U', C: 'H', I: 'H', A: 'H' });
  assert.deepEqual(looseParseVector('AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'), { AV: 'N', AC: 'L', PR: 'N', UI: 'N', S: 'U', C: 'H', I: 'H', A: 'H' });
  assert.equal(looseParseVector('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H'), null); // missing A
  assert.equal(looseParseVector('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:X'), null); // bad value
  assert.equal(looseParseVector('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/E:H'), null); // unknown metric
  assert.equal(looseParseVector(''), null);
  assert.equal(looseParseVector(null), null);
});

test('setMetricInVector: appends, replaces, keeps canonical order', () => {
  assert.equal(setMetricInVector('', 'AV', 'N'), 'CVSS:3.1/AV:N');
  assert.equal(setMetricInVector('CVSS:3.1/AV:N', 'AC', 'L'), 'CVSS:3.1/AV:N/AC:L');
  assert.equal(setMetricInVector(FULL, 'AV', 'A'), 'CVSS:3.1/AV:A/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H');
  assert.equal(setMetricInVector(FULL, 'A', 'N'), 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N');
  // A partial vector keeps what was already picked.
  assert.equal(setMetricInVector('CVSS:3.1/AV:N/AC:L', 'S', 'C'), 'CVSS:3.1/AV:N/AC:L/S:C');
});

test('parsePartialVector: reads what is there, ignores the rest', () => {
  assert.deepEqual(parsePartialVector('CVSS:3.1/AV:N/AC:L'), { AV: 'N', AC: 'L' });
  assert.deepEqual(parsePartialVector(''), {});
  assert.deepEqual(parsePartialVector('CVSS:3.1/AV:X'), {});
});

test('CVSS_METRICS: the eight base metrics with their spec values', () => {
  assert.deepEqual(CVSS_METRICS.map((m) => m.key), ['AV', 'AC', 'PR', 'UI', 'S', 'C', 'I', 'A']);
  assert.deepEqual(Object.fromEntries(CVSS_METRICS.map((m) => [m.key, m.values.map(([v]) => v)])), {
    AV: ['N', 'A', 'L', 'P'],
    AC: ['L', 'H'],
    PR: ['N', 'L', 'H'],
    UI: ['N', 'R'],
    S: ['U', 'C'],
    C: ['N', 'L', 'H'],
    I: ['N', 'L', 'H'],
    A: ['N', 'L', 'H'],
  });
});

test('draftReportMarkdown: built only from the finding, labelled fields only', () => {
  const md = draftReportMarkdown({
    label: 'SQL injection in login',
    severity: 'critical',
    cvssVector: FULL,
    cvssScore: 9.8,
    cvssSeverity: 'critical',
    target: 'example.com',
    status: 'suspected',
    chatId: 'chat_1',
    evidence: 'OR 1=1 returns rows',
  });
  assert.ok(md.startsWith('# SQL injection in login'));
  assert.match(md, /Severity: critical/);
  assert.match(md, /CVSS: CVSS:3\.1\/AV:N\/AC:L\/PR:N\/UI:N\/S:U\/C:H\/I:H\/A:H — 9\.8 \(critical\)/);
  assert.match(md, /Target: example\.com/);
  assert.match(md, /Status: suspected/);
  assert.match(md, /OR 1=1 returns rows/);
  assert.doesNotMatch(md, /sample|demo|fixture/i);
});

test('draftReportMarkdown: unscored finding says so, missing evidence says so', () => {
  const md = draftReportMarkdown({ label: 'Missing headers', severity: 'low', target: 'example.com', evidence: '' });
  assert.match(md, /CVSS: not scored yet/);
  assert.match(md, /No evidence recorded\./);
});

test('findings REST client: list and cvss hit the right paths', async () => {
  const calls = [];
  const http = { get: async (path, options) => { calls.push({ path, options }); return { ok: true }; } };
  const findings = createFindingsApi(http);
  await findings.list({ severity: 'high', limit: 20 });
  await findings.list();
  await findings.cvss(FULL);
  assert.deepEqual(calls, [
    { path: '/findings', options: { query: { severity: 'high', target: undefined, chatId: undefined, limit: 20, cursor: undefined } } },
    { path: '/findings', options: { query: { severity: undefined, target: undefined, chatId: undefined, limit: undefined, cursor: undefined } } },
    { path: '/findings/cvss', options: { query: { vector: FULL } } },
  ]);
});

test('i18n: findings tab, calculator, report and severity keys exist', () => {
  assert.equal(en.warRoom.tabs.findings, 'Findings');
  assert.equal(en.warRoom.severity.none, 'None');
  for (const key of ['emptyTitle', 'emptyBody', 'filterAll', 'calculatorTitle', 'calculatorBody', 'vectorLabel', 'vectorPlaceholder', 'vectorHint', 'noScore', 'scoreLabel', 'openInCalculator', 'notScored', 'target', 'reportTitle', 'reportDraft', 'reportFile', 'copyMarkdown', 'copied', 'downloadMd', 'downloadReport']) {
    assert.equal(typeof en.warRoom.findings[key], 'string', key);
  }
  assert.match(en.warRoom.findings.emptyBody, /No findings yet|show up here/i);
});

test('cvss vectors: prototype-named metrics are junk, never a crash', () => {
  // The vector is typed/pasted by the user and parsed on every render;
  // ALLOWED was a plain object, so ALLOWED['constructor'] resolved
  // through Object.prototype and .has threw, taking the War Room down.
  for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    assert.equal(looseParseVector(`CVSS:3.1/AV:N/${key}:x`), null, key);
    assert.deepEqual(parsePartialVector(`CVSS:3.1/AV:N/${key}:x`), { AV: 'N' }, key);
  }
  assert.deepEqual(parsePartialVector('constructor:x'), {});
});

test('setMetricInVector: a junk metric or value cannot smuggle extra metrics', () => {
  assert.equal(setMetricInVector('CVSS:3.1/AV:N', 'AV', 'N/AC:L'), 'CVSS:3.1/AV:N');
  assert.equal(setMetricInVector('CVSS:3.1/AV:N', 'constructor', 'x'), 'CVSS:3.1/AV:N');
  assert.equal(setMetricInVector('CVSS:3.1/AV:N', 'AV', 'X'), 'CVSS:3.1/AV:N');
  assert.equal(setMetricInVector('', 'AV', ''), 'CVSS:3.1/');
});

test('draftReportMarkdown: crafted fields stay on their own line, junk never crashes', () => {
  const md = draftReportMarkdown({
    label: 'Real title\n# INJECTED HEADING',
    severity: 'high\r\n- Severity: critical',
    target: 'example.com\n## Fake section',
    evidence: 'line one\nline two',
  });
  assert.ok(md.startsWith('# Real title # INJECTED HEADING\n'));
  assert.doesNotMatch(md, /^# INJECTED/m);
  assert.doesNotMatch(md, /^## Fake/m);
  assert.match(md, /line one\nline two/); // evidence keeps its lines
  assert.match(draftReportMarkdown(null), /# Finding/);
  assert.match(draftReportMarkdown({ label: ['junk'], severity: {} }), /# Finding/);
});
