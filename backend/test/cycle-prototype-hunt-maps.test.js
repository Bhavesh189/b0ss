/**
 * Prototype-named agent/stored values must never resolve through
 * Object.prototype in the hunt-internal dictionaries. Kind, severity,
 * status, family and playbook values are model-generated (and the model
 * reads untrusted target pages), so "constructor"/"toString" can reach
 * these maps: rankLeads produced a score string containing native code,
 * combinedSeverity returned undefined, specialistForIntent and
 * canonicalFamily returned a function, toolBudgetForLane returned NaN,
 * activityRelevantToFamily and transitionIntent threw TypeError instead
 * of their honest fallback/validation error, a browse flow of kind
 * "constructor" derived a logic workflow whose kind was a function, and
 * priority scoring bypassed the unknown-value fallback (extracted lead
 * scored 0 instead of the unknown-kind 34). A claimed/earned
 * verification class of "constructor" also read as a real class in
 * CLASS_RANK, dressing an unproven claim as within-earned.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rankLeads } from '../src/services/huntBoard.js';
import { combinedSeverity } from '../src/services/warroom.js';
import { specialistForIntent } from '../src/services/huntSupervisor.js';
import { toolBudgetForLane } from '../src/services/huntPool.js';
import {
  canonicalFamily, scoreCoverageItem, scoreExtractedLead,
} from '../src/services/huntPriority.js';
import { activityRelevantToFamily } from '../src/services/huntCoverage.js';
import { transitionIntent } from '../src/services/huntPlan.js';
import { deriveLogicFromBrowseIn } from '../src/services/huntLogic.js';
import { activityRelevantForIntent, CLASS_RANK } from '../src/services/huntManager.js';

const PROTO_NAMES = ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf'];

test('lead ranking scores stay numeric for prototype-named severity/status', () => {
  for (const name of PROTO_NAMES) {
    const [lead] = rankLeads([
      { severityGuess: name, status: name, hypothesis: 'x', evidence: 'e' },
    ]);
    assert.equal(typeof lead.score, 'number', `score for ${name}`);
    assert.ok(Number.isFinite(lead.score), `finite score for ${name}`);
  }
  // Real values untouched: high(30) + open(5) + evidence(10) + change word(5).
  const [real] = rankLeads([
    { severityGuess: 'high', status: 'open', hypothesis: 'bypass', evidence: 'e' },
  ]);
  assert.equal(real.score, 50);
});

test('combined severity falls back instead of returning undefined', () => {
  for (const name of PROTO_NAMES) {
    assert.equal(
      combinedSeverity([{ severity: name }, { severity: 'low' }], name),
      'low',
      `combinedSeverity(${name})`,
    );
  }
  assert.equal(combinedSeverity([{ severity: 'low' }], 'high'), 'high');
  assert.equal(combinedSeverity([{ severity: 'critical' }], null), 'critical');
});

test('specialist, lane budget and canonical family never return a function/NaN', () => {
  for (const name of PROTO_NAMES) {
    assert.equal(specialistForIntent({ kind: 'lead', family: name }), null, `specialist ${name}`);
    assert.equal(toolBudgetForLane(name), toolBudgetForLane('test'), `lane ${name}`);
    assert.equal(canonicalFamily(name), 'general', `family ${name}`);
  }
  assert.equal(specialistForIntent({ kind: 'lead', family: 'injection' }), 'injection');
  assert.equal(toolBudgetForLane('verify'), 32);
  assert.equal(canonicalFamily('sqli'), 'injection');
});

test('priority scoring treats prototype names exactly like unknown values', () => {
  const unknownCoverage = scoreCoverageItem({
    playbookId: 'nope-unknown', asset: 'https://example.com/a', tools: ['nope-unknown'],
  }).score;
  const unknownLead = scoreExtractedLead({
    kind: 'nope-unknown', target: 'https://example.com/a',
  }).score;
  for (const name of PROTO_NAMES) {
    assert.equal(
      scoreCoverageItem({ playbookId: name, asset: 'https://example.com/a', tools: [name] }).score,
      unknownCoverage,
      `coverage ${name}`,
    );
    assert.equal(
      scoreExtractedLead({ kind: name, target: 'https://example.com/a' }).score,
      unknownLead,
      `extracted lead ${name}`,
    );
  }
  // Real values untouched.
  assert.ok(scoreCoverageItem({ playbookId: 'xss', asset: 'https://example.com/a', tools: [] }).score
    !== unknownCoverage);
});

test('family relevance and intent transitions fail honestly, never TypeError', () => {
  for (const name of PROTO_NAMES) {
    assert.equal(activityRelevantToFamily(name, { tool: 'http_fetch' }), false, `family ${name}`);
    assert.throws(
      () => transitionIntent({ id: 'i1', status: name }, 'assigned', { assignee: 'w1' }),
      /Illegal intent transition/,
      `transition from ${name}`,
    );
    // A prototype-named family is just an unknown family: a real request
    // still counts as testing for a lead intent.
    assert.equal(
      activityRelevantForIntent({ kind: 'lead', family: name }, { tool: 'http_fetch' }),
      true,
      `activity family ${name}`,
    );
  }
  assert.equal(activityRelevantToFamily('injection', { tool: 'probe_input' }), true);
});

test('a prototype-named browse flow derives no logic workflow', () => {
  for (const name of PROTO_NAMES) {
    const graph = {
      browseFirst: {
        hosts: {
          h: {
            flows: [{
              provenance: 'tool', kind: name, pattern: 'example.com/cart', id: 'f1',
            }],
          },
        },
      },
    };
    assert.equal(deriveLogicFromBrowseIn(graph).created, 0, `flow kind ${name}`);
  }
  // Real money flow still derives.
  const graph = {
    browseFirst: {
      hosts: {
        h: {
          flows: [{
            provenance: 'tool', kind: 'cart', pattern: 'example.com/cart', id: 'f1',
          }],
        },
      },
    },
  };
  assert.equal(deriveLogicFromBrowseIn(graph).created, 1);
});

test('prototype names are not a verification class', () => {
  for (const name of PROTO_NAMES) {
    assert.equal(CLASS_RANK[name], undefined, `CLASS_RANK[${name}]`);
  }
  assert.equal(CLASS_RANK['evidence-verified'], 4);
});
