// Reply to a message: snippet trimming and the swipe-to-reply thresholds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteSnippet, quoteOf, canQuote, swipeIntent, swipeOffset, isReplySwipe, SWIPE_REPLY_PX, SWIPE_MAX_PX, REPLY_SNIPPET_CHARS } from '../src/features/chat/replyTo.js';

test('quoteSnippet: one line, whitespace collapsed', () => {
  assert.equal(quoteSnippet('  hello\n\n  world\t!  '), 'hello world !');
  assert.equal(quoteSnippet(''), '');
  assert.equal(quoteSnippet(null), '');
});

test('quoteSnippet: at most 160 chars, ellipsis only when cut', () => {
  assert.equal(REPLY_SNIPPET_CHARS, 160);
  const exact = 'a'.repeat(160);
  assert.equal(quoteSnippet(exact), exact);
  const cut = quoteSnippet(`${'word '.repeat(80)}end`);
  assert.ok(cut.length <= 160);
  assert.ok(cut.endsWith('…'));
  assert.ok(!cut.includes(' …'), 'no space before the ellipsis');
  assert.equal(quoteSnippet('abcdef', 4), 'abc…');
});

test('quoteOf / canQuote', () => {
  assert.deepEqual(quoteOf({ id: 'msg_1', role: 'assistant', content: 'Found  it\nhere' }), { messageId: 'msg_1', role: 'assistant', snippet: 'Found it here' });
  assert.equal(canQuote({ id: 'msg_1' }), true);
  assert.equal(canQuote({ id: 'user_x1' }), false); // still being sent
  assert.equal(canQuote({ id: 'reply_x1', isStreaming: true }), false);
  assert.equal(canQuote({ id: 'msg_2', error: {} }), false);
  assert.equal(canQuote(null), false);
});

test('swipeIntent: right = swipe, vertical/left = scroll, tiny = undecided', () => {
  assert.equal(swipeIntent(4, 3), 'undecided');
  assert.equal(swipeIntent(30, 5), 'swipe');
  assert.equal(swipeIntent(5, 30), 'scroll');
  assert.equal(swipeIntent(-30, 0), 'scroll');
  assert.equal(swipeIntent(20, 18), 'scroll'); // diagonal: let the list scroll
});

test('swipeOffset / isReplySwipe: threshold and rubber band', () => {
  assert.equal(swipeOffset(-20), 0);
  assert.equal(swipeOffset(40), 40);
  assert.equal(swipeOffset(SWIPE_REPLY_PX), SWIPE_REPLY_PX);
  assert.ok(swipeOffset(SWIPE_REPLY_PX + 20) < SWIPE_REPLY_PX + 20);
  assert.equal(swipeOffset(1000), SWIPE_MAX_PX);
  assert.equal(isReplySwipe(SWIPE_REPLY_PX - 1), false);
  assert.equal(isReplySwipe(SWIPE_REPLY_PX), true);
});

test('quoteSnippet: cut never splits an emoji, flag or Devanagari akshar', () => {
  // A raw slice(0, 159) left a lone surrogate half of the flag on screen
  // (rendered as �) and stripped the matra off कि.
  const flag = quoteSnippet(`${'a'.repeat(158)}🇮🇳${'b'.repeat(10)}`);
  assert.ok(flag.length <= 160 && flag.endsWith('…'));
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(flag), 'no lone surrogate');
  const hindi = quoteSnippet(`${'a'.repeat(158)}किताब ${'b'.repeat(10)}`);
  assert.ok(hindi.includes('कि') || !hindi.includes('क'), `akshar kept whole or dropped: ${hindi.slice(-8)}`);
  const family = quoteSnippet(`${'a'.repeat(150)}👨‍👩‍👧‍👦${'b'.repeat(20)}`);
  assert.ok(!family.includes('‍…') && family.endsWith('…'), 'no dangling ZWJ before ellipsis');
  assert.equal(quoteSnippet('hello', 0), '');
  assert.equal(quoteSnippet('hello', 1), '…');
  assert.equal(quoteSnippet('hello', NaN), '');
});

test('truncateText via quoteSnippet: Infinity means no cut', () => {
  assert.equal(quoteSnippet('hello world', Infinity), 'hello world');
});
