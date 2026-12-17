import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCallSummary } from '../src/features/chat/callSummary.js';

test('call summary chip: saved summary lines parse with duration', () => {
  assert.deepEqual(parseCallSummary('Call summary — 2:34, 5 turns. You asked: "x"'), { duration: '2:34' });
  assert.deepEqual(parseCallSummary('Call summary — 0:45, aapne 2 baar bola. Aapne poocha: "x"'), { duration: '0:45' });
  assert.deepEqual(parseCallSummary('कॉल सारांश — 12:05, आपने 3 बार बोला।'), { duration: '12:05' });
});

test('call summary chip: ordinary replies are not summaries', () => {
  assert.equal(parseCallSummary('Call summary of the hunt is ready'), null);
  assert.equal(parseCallSummary('Here is a call summary — 2:34'), null);
  assert.equal(parseCallSummary(''), null);
  assert.equal(parseCallSummary(null), null);
});
