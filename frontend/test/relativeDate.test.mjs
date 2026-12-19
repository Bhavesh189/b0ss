// Relative date labels (2026-12-19 frontend cycle): formatRelativeDate
// treated every future date as "Today" (days <= 0), so a hunt scheduled
// for tomorrow or next month read "Next: Today" in ScheduledHunts, and
// junk/missing timestamps rendered "Invalid Date" (or "1 Jan" for null,
// the epoch) across admin, sidebar, library and notifications.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatRelativeDate, formatShortDate, formatTime, isSameDay } from '../src/utils/date.js';

const now = new Date('2026-12-19T10:00:00');

test('today and yesterday keep their labels', () => {
  assert.equal(formatRelativeDate('2026-12-19T00:01:00', now), 'Today');
  assert.equal(formatRelativeDate('2026-12-19T23:59:00', now), 'Today');
  assert.equal(formatRelativeDate('2026-12-18T23:59:00', now), 'Yesterday');
});

test('future dates are never "Today"', () => {
  assert.equal(formatRelativeDate('2026-12-20T09:00:00', now), 'Tomorrow');
  assert.equal(formatRelativeDate('2026-12-25T09:00:00', now), '25 Dec');
  assert.equal(formatRelativeDate('2027-01-19T09:00:00', now), '19 Jan 2027');
});

test('past dates beyond yesterday show the short date, year only when different', () => {
  assert.equal(formatRelativeDate('2026-12-01T09:00:00', now), '1 Dec');
  assert.equal(formatRelativeDate('2025-12-01T09:00:00', now), '1 Dec 2025');
});

test('junk or missing timestamps render empty, never "Invalid Date" or the epoch', () => {
  for (const junk of ['junk', '', null, undefined, NaN, {}, []]) {
    assert.equal(formatRelativeDate(junk, now), '', String(junk));
    assert.equal(formatShortDate(junk, now), '', String(junk));
    assert.equal(formatTime(junk), '', String(junk));
  }
});

test('isSameDay is false for junk instead of grouping on the epoch', () => {
  assert.equal(isSameDay('2026-12-19T01:00:00', '2026-12-19T23:00:00'), true);
  assert.equal(isSameDay(null, null), false);
  assert.equal(isSameDay('junk', 'junk'), false);
});
