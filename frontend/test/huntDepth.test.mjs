/*
  Cycle 26 hunt-depth surfacing helpers: caps, honest nulls, counts
  coerced, unverified classes kept separate, hostile strings passed
  through as plain text data (rendered escaped by React).
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  browseRows, frontierRows, authzRows, logicRows, findingsRows,
  governorRows, contextCostRows, optionsRows, pctOf, DEPTH_CAPS,
} from '../src/features/warroom/planPanel.js';

test('depth helpers: missing sections are honest nulls, never invented zeros', () => {
  for (const fn of [browseRows, frontierRows, authzRows, logicRows, findingsRows, governorRows, contextCostRows]) {
    assert.equal(fn(null), null);
    assert.equal(fn({}), null);
  }
  assert.equal(pctOf(1, 0), null);
  assert.equal(pctOf(1, 4), 25);
});

test('depth helpers: lists capped, counts coerced, strings bounded', () => {
  const hostile = '<img src=x onerror=alert(1)>' + 'a'.repeat(500);
  const status = {
    browseFirst: {
      required: true, status: 'exploring', accountedHosts: '2', totalHosts: 4,
      toolPages: 9, toolFlows: 3, blockedCount: 1, waivedHosts: 0,
      hosts: Array.from({ length: 30 }, (_, i) => ({
        asset: i === 0 ? hostile : `app${i}.example.com`, status: 'exploring',
        toolPages: 1, flowKinds: ['login', 'search'],
      })),
    },
    depth: {
      frontier: {
        phase: 1, frozen: true, total: 100, accounted: 40, tested: 30,
        closedWithReason: 10, unresolved: 60,
        next: Array.from({ length: 50 }, () => ({ assetKey: hostile, riskFamily: 'authz', actor: 'A', status: 'untested' })),
      },
      authz: { resources: 2, cells: 6, leak: 1, suspected: 1, next: [{ method: 'GET', host: hostile, pathTemplate: '/x', actor: 'B', state: 'leak' }] },
      findings: { verificationClasses: { evidenceVerified: 1, evidenceCandidate: 2, legacyVerified: 3, suspected: 4 }, observations: 5 },
      media: { recordings: 2, bound: 1, failed: 1, bytes: 10, maxRecordings: 40 },
    },
    businessLogic: { present: true, workflows: 2, cases: 8, held: 3, violated: 1, open: 4, unaccountedHigh: 2, next: [] },
    governor: {
      known: true,
      hosts: Array.from({ length: 30 }, (_, i) => ({
        host: `h${i}.example.com`, braked: i === 29, strikes: i, tokens: 1, capacity: 10, stats: {},
      })),
      totals: { hosts: 30, braked: 1, deferrals: 2, deniedRate: 3, responses429: 4, responses503: 5 },
    },
    contextCost: {
      known: true, estTokens: 12000, providerPromptTokens: 11000, providerCompletionTokens: 200,
      sections: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`s${i}`, { estTokens: i * 100 }])),
    },
    availableActions: [
      { id: 'a', label: hostile, available: true },
      { id: 'b', label: 'Retry', available: false },
    ],
    recovery: { quarantined: 1 },
  };
  const browse = browseRows(status);
  assert.equal(browse.hosts.length, DEPTH_CAPS.hosts);
  assert.equal(browse.hostsTruncated, 22);
  assert.equal(browse.pct, 50);
  assert.ok(browse.hosts[0].asset.length <= 160, 'host string bounded');
  const frontier = frontierRows(status);
  assert.equal(frontier.next.length, DEPTH_CAPS.next);
  assert.equal(frontier.pct, 40);
  assert.ok(frontier.next[0].assetKey.length <= 160);
  const authz = authzRows(status);
  assert.equal(authz.leak, 1);
  assert.ok(authz.next[0].host.length <= 160);
  assert.equal(logicRows(status).violated, 1);
  const findings = findingsRows(status);
  assert.deepEqual(
    [findings.evidenceVerified, findings.evidenceCandidate, findings.legacyVerified, findings.suspected],
    [1, 2, 3, 4], 'classes stay separate, never merged into confirmed');
  assert.equal(findings.media.recordings, 2);
  const governor = governorRows(status);
  assert.equal(governor.hosts.length, DEPTH_CAPS.hosts);
  assert.equal(governor.hosts[0].braked, true, 'braked hosts first');
  assert.equal(contextCostRows(status).sections.length, DEPTH_CAPS.sections);
  const options = optionsRows(status);
  assert.equal(options.availableCount, 1);
  assert.equal(options.unavailableCount, 1);
  assert.ok(options.labels[0].length <= 120);
  assert.equal(options.quarantined, 1);
});

test('depth string caps never split a grapheme', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const browse = browseRows({
    browseFirst: {
      required: true,
      hosts: [{ asset: `${'a'.repeat(159)}किताब`, status: `${'s'.repeat(39)}🇮🇳x`, flowKinds: [] }],
    },
  });
  assert.ok(browse.hosts[0].asset.length <= 160);
  assert.ok(browse.hosts[0].asset.includes('कि') || !browse.hosts[0].asset.includes('क'),
    `akshar whole or dropped: ${browse.hosts[0].asset.slice(-4)}`);
  assert.ok(!lone.test(browse.hosts[0].status), 'no lone surrogate in status cap');
});
