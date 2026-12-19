import { LIMITS } from '../../config/app.js';
import { isSameDay } from '../../utils/date.js';

/*
  Turns a flat message list into render rows:
    { type: 'day', date }                       a date divider
    { type: 'message', message, isFirstInGroup, isLastInGroup }
  Consecutive messages from the same sender, close together in time, form a group.

  Row keys are unique within the render: a repeated id (merged duplicate)
  or the same day divider appearing twice in an out-of-order list used to
  hand React duplicate keys, and a message with neither clientKey nor id
  got an undefined key — both make React reuse the wrong bubble. Normal
  ids keep their bare key so prepending earlier history remounts nothing;
  only a collision earns an index suffix.
*/
export function groupMessages(messages) {
  const list = Array.isArray(messages)
    ? messages.filter((message) => message && typeof message === 'object')
    : [];
  const rows = [];
  const seenKeys = new Set();
  const uniqueKey = (base, index) => {
    const key = base === undefined || base === null || base === '' ? `row-${index}` : String(base);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      return key;
    }
    const suffixed = `${key}#${index}`;
    seenKeys.add(suffixed);
    return suffixed;
  };

  list.forEach((message, index) => {
    const previous = list[index - 1];
    const next = list[index + 1];

    if (!previous || !isSameDay(previous.createdAt, message.createdAt)) {
      rows.push({ type: 'day', date: message.createdAt, key: uniqueKey(`day-${message.createdAt}`, index) });
    }

    rows.push({
      type: 'message',
      key: uniqueKey(message.clientKey ?? message.id, index),
      message,
      isFirstInGroup: !belongTogether(previous, message),
      isLastInGroup: !belongTogether(message, next),
    });
  });

  return rows;
}

function belongTogether(a, b) {
  if (!a || !b || a.role !== b.role) return false;
  if (!isSameDay(a.createdAt, b.createdAt)) return false;
  const gap = new Date(b.createdAt) - new Date(a.createdAt);
  // A negative gap (clock skew between an optimistic client row and the
  // server's, or a merged out-of-order list) is not "close together":
  // gap < limit alone grouped messages hours apart.
  return gap >= 0 && gap < LIMITS.messageGroupGapMs;
}
