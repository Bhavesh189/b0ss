/**
 * Cron cycle 2026-12-19 (backend): the LLM stream reader only parsed
 * up to the last "\n\n" in its buffer and dropped whatever remained
 * when the provider closed — so a final event without a trailing
 * blank line (often the usage chunk, finish_reason, last content or
 * a tool-call fragment) was silently lost, and a provider speaking
 * CRLF (legal SSE) had its whole reply buffered and dropped, coming
 * back as an empty answer. Now the parser is line-based (LF / CRLF /
 * CR), joins multi-line data: per the SSE spec, and flushes the
 * decoder + trailing event at end of stream.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let server;
let llm;

const ev = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const contentEv = (text, extra = {}) => ({ choices: [{ delta: { content: text }, ...extra }] });

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const { model } = JSON.parse(raw || '{}');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (model === 'tail-no-blank') {
        // Last event (content + finish + usage) has no trailing blank line.
        res.write(ev(contentEv('hello ')));
        return res.end(`data: ${JSON.stringify({
          choices: [{ delta: { content: 'world' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 7, completion_tokens: 2 },
        })}`);
      }
      if (model === 'tail-single-newline') {
        res.write(ev(contentEv('a')));
        return res.end(`data: ${JSON.stringify(contentEv('b', { finish_reason: 'stop' }))}\n`);
      }
      if (model === 'crlf-stream') {
        const line = (obj) => `data: ${JSON.stringify(obj)}\r\n\r\n`;
        res.write(line(contentEv('crlf ')));
        res.write(line(contentEv('works', { finish_reason: 'stop' })));
        return res.end('data: [DONE]\r\n\r\n');
      }
      if (model === 'cr-stream') {
        const line = (obj) => `data: ${JSON.stringify(obj)}\r\r`;
        res.write(line(contentEv('cr ')));
        return res.end(line(contentEv('works', { finish_reason: 'stop' })));
      }
      if (model === 'multiline-data') {
        // SSE spec: consecutive data: lines are one event, joined by \n.
        const json = JSON.stringify(contentEv('joined', { finish_reason: 'stop' }));
        const mid = Math.floor(json.length / 2);
        return res.end(`data: ${json.slice(0, mid)}\ndata: ${json.slice(mid)}\n\n`);
      }
      if (model === 'two-events-one-block') {
        // Non-spec but seen in the wild: two complete events, no blank
        // line between. Neither may be lost.
        return res.end(
          `data: ${JSON.stringify(contentEv('one '))}\n`
          + `data: ${JSON.stringify(contentEv('two', { finish_reason: 'stop' }))}\n\n`,
        );
      }
      if (model === 'tail-tool-call') {
        res.write(ev({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'probe', arguments: '{"a":' } }] } }] }));
        return res.end(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }],
        })}`);
      }
      if (model === 'keepalive-and-junk-tail') {
        res.write(': keepalive\n\n');
        res.write('event: ping\ndata: {"choices":[]}\n\n');
        res.write(ev(contentEv('ok', { finish_reason: 'stop' })));
        return res.end('data: [DONE]'); // no trailing newline at all
      }
      if (model === 'partial-junk-tail') {
        res.write(ev(contentEv('kept', { finish_reason: 'stop' })));
        return res.end('data: {"choices":[{"delta":{"content":"trunc');
      }
      if (model === 'split-chunks') {
        // Event split across TCP writes, CRLF split across writes too.
        const full = `data: ${JSON.stringify(contentEv('split ok', { finish_reason: 'stop' }))}\r\n\r\n`;
        res.write(full.slice(0, 10));
        res.write(full.slice(10, full.length - 3)); // ends with \r
        return res.end(full.slice(full.length - 3)); // \n\r\n
      }
      if (model === 'junk-events') {
        res.write('data: null\n\n');
        res.write('data: 42\n\n');
        res.write(ev({ choices: [{ delta: { content: 123, tool_calls: [null, 'x'] } }] }));
        return res.end(ev(contentEv('survived', { finish_reason: 'stop' })));
      }
      if (model === 'many-events') {
        let all = '';
        for (let i = 0; i < 20000; i += 1) all += ev(contentEv('x'));
        return res.end(all + ev(contentEv('!', { finish_reason: 'stop' })));
      }
      return res.end(ev(contentEv('hello', { finish_reason: 'stop' })));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.AI_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  process.env.AI_API_KEY = 'test-key';
  process.env.AI_MODEL = 'ok-model';
  llm = await import('../src/services/llm.js');
});

after(() => { server.closeAllConnections?.(); server.close(); });

const ask = (model, extra = {}) =>
  llm.chatCompletions({ messages: [{ role: 'user', content: 'hi' }], model, stream: true, ...extra });

test('final event without trailing blank line is not dropped', async () => {
  let seen = '';
  const res = await ask('tail-no-blank', { onDelta: (t) => { seen += t; } });
  assert.equal(res.content, 'hello world');
  assert.equal(seen, 'hello world');
  assert.equal(res.finishReason, 'stop');
  assert.equal(res.usageReported, true);
  assert.equal(res.usage.prompt_tokens, 7);
  assert.equal(res.usage.completion_tokens, 2);
});

test('final event with a single trailing newline is not dropped', async () => {
  const res = await ask('tail-single-newline');
  assert.equal(res.content, 'ab');
  assert.equal(res.finishReason, 'stop');
});

test('CRLF stream parses instead of returning an empty reply', async () => {
  const res = await ask('crlf-stream');
  assert.equal(res.content, 'crlf works');
  assert.equal(res.finishReason, 'stop');
});

test('CR-only stream parses', async () => {
  const res = await ask('cr-stream');
  assert.equal(res.content, 'cr works');
  assert.equal(res.finishReason, 'stop');
});

test('multi-line data: is joined into one event', async () => {
  const res = await ask('multiline-data');
  assert.equal(res.content, 'joined');
  assert.equal(res.finishReason, 'stop');
});

test('two complete events in one block are both kept', async () => {
  const res = await ask('two-events-one-block');
  assert.equal(res.content, 'one two');
  assert.equal(res.finishReason, 'stop');
});

test('tool-call fragment in the trailing event is kept', async () => {
  const res = await ask('tail-tool-call');
  assert.equal(res.finishReason, 'tool_calls');
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, 'probe');
  assert.equal(res.toolCalls[0].arguments, '{"a":1}');
});

test('keepalive comments, event: lines and bare [DONE] tail are fine', async () => {
  const res = await ask('keepalive-and-junk-tail');
  assert.equal(res.content, 'ok');
  assert.equal(res.finishReason, 'stop');
});

test('truncated junk tail is ignored, kept content survives', async () => {
  const res = await ask('partial-junk-tail');
  assert.equal(res.content, 'kept');
  assert.equal(res.finishReason, 'stop');
});

test('junk events do not crash the stream', async () => {
  const res = await ask('junk-events');
  assert.equal(res.content, 'survived');
  assert.equal(res.finishReason, 'stop');
  assert.equal(res.toolCalls.length, 0);
});

test('20k events in one write parse fully (no quadratic rescan)', async () => {
  const started = Date.now();
  const res = await ask('many-events');
  assert.equal(res.content.length, 20001);
  assert.equal(res.finishReason, 'stop');
  assert.ok(Date.now() - started < 5000, 'many-events parse too slow');
});

test('event and CRLF split across chunks still parse once', async () => {
  const res = await ask('split-chunks');
  assert.equal(res.content, 'split ok');
  assert.equal(res.finishReason, 'stop');
});
