/*
  Cycle 26: frontend/backend hunt-entry parity. The toggle display
  mirror (frontend huntEntry.js) must agree with the server rule
  (backend huntEntry.js + agent.js context derivation) over generated
  text x scope combinations — including the Cycle 18 foreign-target,
  fresh-program-link, asset-exact and negated-stop rules. Any drift
  fails here instead of silently mis-displaying Non-stop.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveNonStop, detectHuntIntent as feIntent, analyzeTargetContext as feTarget } from '../src/features/chat/huntEntry.js';
import {
  resolveHuntEntry, analyzeTargetContext as beTarget, detectHuntIntent as beIntent,
} from '../../backend/src/services/huntEntry.js';

const TEXTS = [
  'hack kar de', 'pentest karo', 'hunt kar do', 'program ko test karo',
  'non-stop hunt chalao', 'hack this program', 'keep hunting', 'chalao',
  'shuru karo', 'go', "don't stop", 'rukna mat', 'chalao bhai',
  "don't stop, hack kar de", 'rukna mat, hack karo', 'band nahi karna, hunt karo',
  'hack mat kar', "don't hack this", 'stop the hunt', 'non-stop off karo',
  'Start the hunt', 'Not now', 'use a sub-agent to scan', 'budget test hunt chalao',
  'how to hack a website', 'what is bug bounty', 'test karo', 'scan subdomains',
  'continue the hunt', 'hack kar de app.example.com', 'hack kar de example.com',
  'hack kar de evil.com', 'hack kar de https://hackerone.com/example',
  'hack kar de https://hackerone.com/otherprog', 'hack kar de https://app.example.com:8443/admin',
  'hack kar de https://app.example.com:9999/admin', 'hack kar de https://app.example.com/public/page',
  'Example program hack kar de', 'OtherProg hack kar de', 'normal chat karo',
];
const PROGRAM = { name: 'Example', url: 'https://hackerone.com/example', handle: 'example' };
const SCOPES = [
  null,
  { huntProgram: null, assets: [] },
  { huntProgram: PROGRAM, assets: [{ identifier: 'app.example.com' }] },
  { huntProgram: PROGRAM, assets: [] },
  { huntProgram: null, assets: [{ identifier: '*.example.com' }] },
  { huntProgram: null, assets: [{ identifier: 'https://app.example.com:8443/admin' }] },
  { huntProgram: PROGRAM, assets: [{ identifier: 'app.example.com' }], programs: [{ name: 'OtherProg', handle: 'otherprog' }] },
  { huntProgram: null, assets: [{ identifier: 'app.example.com' }], binding: { kind: 'owned' } },
  { huntProgram: null, assets: [{ identifier: 'app.example.com' }], binding: { kind: 'armory' } },
  { huntProgram: null, assets: [{ identifier: 'app.example.com' }], binding: { kind: 'armory', implicit: true } },
  { huntProgram: null, assets: [], programs: [{ name: 'OtherProg', handle: 'otherprog' }] },
  { huntProgram: PROGRAM, assets: [{ identifier: '*.example.com' }], binding: { kind: 'program' } },
];

// Server derivation, exactly as agent.js builds it for a typed turn.
function serverNonStop(text, scope) {
  const assets = scope?.assets ?? [];
  const target = beTarget(text, {
    assets, program: scope?.huntProgram ?? null, knownPrograms: scope?.programs ?? [],
  });
  const explicitBinding = Boolean(assets.length && scope?.binding
    && ['program', 'owned', 'armory'].includes(scope.binding.kind) && !scope.binding.implicit);
  return resolveHuntEntry({
    content: text, nonStop: undefined,
    verifiedProgram: Boolean(scope?.huntProgram) || explicitBinding,
    verifiedScope: Boolean(assets.length),
    targetContext: target.matched, foreignTarget: target.foreign,
    awaitingChoice: false, freeTurn: false,
  }).nonStop;
}

test('entry parity: frontend mirror == backend rule over text x scope combos', () => {
  let combos = 0;
  for (const text of TEXTS) {
    assert.deepEqual(feIntent(text), beIntent(text), `intent: ${text}`);
    for (const scope of SCOPES) {
      combos += 1;
      assert.equal(effectiveNonStop(null, text, scope), serverNonStop(text, scope),
        `${text} @ ${JSON.stringify(scope)}`);
      const fe = feTarget(text, {
        assets: scope?.assets ?? [], program: scope?.huntProgram ?? null, knownPrograms: scope?.programs ?? [],
      });
      const be = beTarget(text, {
        assets: scope?.assets ?? [], program: scope?.huntProgram ?? null, knownPrograms: scope?.programs ?? [],
      });
      assert.deepEqual(
        { matched: fe.matched, foreign: fe.foreign }, { matched: be.matched, foreign: be.foreign },
        `target: ${text} @ ${JSON.stringify(scope)}`);
    }
  }
  assert.equal(combos, TEXTS.length * SCOPES.length);
  assert.ok(combos >= 480, `expected >=480 combos, got ${combos}`);
  // Explicit toggle always wins, both ways.
  assert.equal(effectiveNonStop(true, 'normal chat karo', null), true);
  assert.equal(effectiveNonStop(false, 'hack kar de', SCOPES[2]), false);
});
