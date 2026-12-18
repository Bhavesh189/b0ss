/**
 * Bhavesh, 2026-12-18: on a B0SS call every turn got a predefined
 * "Sorry, could you say that again?". Root cause in live usage rows:
 * completion=320, reasoning=320 — the 320-token budget was spent entirely
 * on reasoning, content came back empty, and the empty-content fallback
 * was that canned line. The reply the caller hears must be the API's
 * answer: enough budget for reasoning + words, minimal reasoning, one
 * best-effort retry when the model returns no words, and a rotating
 * natural line (never a repeat-request) only if it still returns nothing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { config } = await import('../src/config/env.js');
const { voiceReply, voiceFallbackLine } = await import('../src/services/voice.js');

/** A tiny OpenAI-shaped mock whose behaviour each test scripts. */
async function withMockLlm(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const out = handler(body, requests.length);
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const delta = out.content ? { content: out.content } : {};
        res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: out.finish || 'stop' }] })}\n\ndata: [DONE]\n\n`);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: out.content || '', ...(out.toolCalls && { tool_calls: out.toolCalls }) }, finish_reason: out.finish || 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: out.completion ?? 20, completion_tokens_details: { reasoning_tokens: out.reasoning ?? 0 } },
        }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const saved = config.AI_BASE_URL;
  config.AI_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    return await fn(requests);
  } finally {
    config.AI_BASE_URL = saved;
    server.close();
  }
}

test('empty first answer (reasoning ate the budget) retries and speaks the API reply', async () => {
  await withMockLlm((body, n) => (n === 1
    ? { content: '', finish: 'length', completion: 320, reasoning: 320 }
    : { content: 'Haan bhai, samajh gaya. Hunt ka scene ye hai ki scope pehle check hoga.' }), async (requests) => {
    const out = await voiceReply({ text: 'bhai hunt ka kya scene hai', history: [] });
    assert.match(out.reply, /samajh gaya/);
    assert.doesNotMatch(out.reply, /say that again/i);
    assert.equal(requests.length, 2, 'one retry, not a loop');
    // Budget covers reasoning + spoken words; thinking is minimal.
    assert.ok(requests[0].max_tokens >= 1600, `max_tokens ${requests[0].max_tokens}`);
    assert.equal(requests[0].reasoning_effort, 'minimal');
    assert.ok(requests[1].max_tokens > requests[0].max_tokens);
    // Retry carries the best-effort / no-repeat instruction.
    const retrySystem = requests[1].messages.at(-1).content;
    assert.match(retrySystem, /infer their intent/i);
    assert.match(retrySystem, /Do not ask them to repeat/i);
  });
});

test('repeated turns with empty first answers never fall into a canned loop', async () => {
  const answers = ['Pehla jawab bhai.', 'Doosra jawab, alag hai.', 'Teesra jawab bhi naya hai.'];
  let turn = 0;
  await withMockLlm((body, n) => (n % 2 === 1
    ? { content: '', finish: 'length', completion: 320, reasoning: 320 }
    : { content: answers[turn++] }), async () => {
    const replies = [];
    for (const text of ['bhai sun', 'aur bata', 'phir kya hua']) {
      const out = await voiceReply({ text, history: replies.map((r) => ({ role: 'assistant', text: r })) });
      replies.push(out.reply);
    }
    assert.deepEqual(replies, answers);
    assert.equal(new Set(replies).size, 3);
    for (const r of replies) assert.doesNotMatch(r, /say that again|phir bolo|dobara bolo/i);
  });
});

test('partial / noisy Hinglish transcript is answered best-effort, prompt says infer intent', async () => {
  await withMockLlm(() => ({ content: 'Haan bhai, report wala kaam samajh gaya, check karke batata hoon.' }), async (requests) => {
    const out = await voiceReply({ text: 'bhai wo... report ka kuch scene tha na', history: [{ role: 'user', text: 'meri report check karni thi' }] });
    assert.match(out.reply, /samajh gaya/);
    assert.equal(requests.length, 1);
    assert.match(requests[0].messages[0].content, /speech recognition and can be imperfect/);
    assert.match(requests[0].messages[0].content, /Infer the user's intent/);
  });
});

test('model returns nothing twice: rotating natural line in his language, never repeat-request', async () => {
  await withMockLlm(() => ({ content: '', finish: 'length', completion: 1600, reasoning: 1600 }), async (requests) => {
    const a = await voiceReply({ text: 'bhai kuch bol', history: [] });
    const b = await voiceReply({ text: 'bhai kuch bol', history: [{ role: 'assistant', text: a.reply }] });
    assert.doesNotMatch(a.reply, /say that again/i);
    assert.doesNotMatch(b.reply, /say that again/i);
    assert.notEqual(a.reply, b.reply, 'fallback rotates, never the same line twice');
    assert.match(a.reply, /bhai/);
    assert.equal(requests.length, 6, 'exactly two retries per turn before canned fallback');
  });
});

test('tool-call-only answer with no words also retries for a spoken reply', async () => {
  await withMockLlm((body, n) => (n === 1
    ? { content: '', toolCalls: [{ id: 'x', type: 'function', function: { name: 'something_else', arguments: '{}' } }] }
    : { content: 'Theek hai bhai, aage badhte hain.' }), async () => {
    const out = await voiceReply({ text: 'bhai aage badho', history: [] });
    assert.equal(out.reply, 'Theek hai bhai, aage badhte hain.');
  });
});

test('streaming turn: empty stream retries and first sentence is spoken from the retry', async () => {
  await withMockLlm((body, n) => (n === 1
    ? { content: '', finish: 'length' }
    : { content: 'Haan bhai. Main yahin hoon, bolo kya scene hai, main sun raha hoon.' }), async () => {
    const spoken = [];
    const out = await voiceReply({ text: 'bhai sun raha hai kya', history: [], onSentence: (s) => spoken.push(s) });
    assert.match(out.reply, /Main yahin hoon/);
    // First chunk is ~2 s of speech, not the 0.7 s opener alone, and
    // it fires earlier than the old 56-char gate (first-audio latency).
    assert.deepEqual(spoken, ['Haan bhai. Main yahin hoon,']);
    assert.equal(out.spokenPrefix, 'Haan bhai. Main yahin hoon,');
  });
});

test('fallback lines rotate and stay in language', () => {
  assert.notEqual(voiceFallbackLine('hinglish', 0), voiceFallbackLine('hinglish', 1));
  assert.match(voiceFallbackLine('hi', 0), /[\u0900-\u097F]/);
  assert.doesNotMatch(voiceFallbackLine('en', 2), /say that again/i);
});

test.after(async () => { await t.teardown(); });
