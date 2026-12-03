import { LIMITS } from '../../config/app';
import { isSameDay } from '../../utils/date';

/*
  Turns a flat message list into render rows:
    { type: 'day', date }                       a date divider
    { type: 'message', message, isFirstInGroup, isLastInGroup }
  Consecutive messages from the same sender, close together in time, form a group.
*/
export function groupMessages(messages) {
  const rows = [];

  messages.forEach((message, index) => {
    const previous = messages[index - 1];
    const next = messages[index + 1];

    if (!previous || !isSameDay(previous.createdAt, message.createdAt)) {
      rows.push({ type: 'day', date: message.createdAt, key: `day-${message.createdAt}` });
    }

    rows.push({
      type: 'message',
      key: message.clientKey ?? message.id,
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
  return new Date(b.createdAt) - new Date(a.createdAt) < LIMITS.messageGroupGapMs;
}
