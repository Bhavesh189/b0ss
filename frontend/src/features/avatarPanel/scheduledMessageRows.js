/*
  Pure row builder for scheduled messages (GET /scheduled-messages),
  shared by the B0SS panel list and the Schedule-message dialog.
  The payload can be partial or from an older build, so junk must
  never crash either list, reach React as a child, or reach the
  cancel route as a path segment. Only a first-seen safe-segment id
  keeps its Cancel button; a duplicate id is one message, one row.
  A run time only counts when it is a real date — junk shows no
  time instead of "Invalid Date". Rows come back soonest first,
  timeless rows last.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

// Backend list limit (scheduler.listSchedules) and content cap
// (createScheduledMessage prompt / title).
const MAX_ITEMS = 200;
const MAX_PROMPT = 4000;
const MAX_TITLE = 200;
// Same safe-segment rule the backend idParam enforces on the route.
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

const safeId = (v) => (typeof v === 'string' && SAFE_ID.test(v) ? v : '');
const text = (v, max) => capText(typeof v === 'string' ? v : '', max);

function realDate(v) {
  if (typeof v !== 'string' || v.length > 40) return null;
  return Number.isNaN(new Date(v).getTime()) ? null : v;
}

export function scheduledMessageRows(data) {
  const page = obj(data) ?? {};
  const seen = new Set();
  const rows = [];
  for (const [index, value] of list(page.items).slice(0, MAX_ITEMS).entries()) {
    const item = obj(value);
    if (!item) continue;
    const id = safeId(item.id);
    // A duplicate id would render two rows cancelling one message.
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    const prompt = text(item.prompt, MAX_PROMPT);
    rows.push({
      key: id ? `${id}#${index}` : `row-${index}`,
      id,
      // The message word for word; a blank prompt falls back to the
      // title, like the raw render always did.
      text: prompt.trim() ? prompt : text(item.title, MAX_TITLE),
      nextRunAt: realDate(item.nextRunAt),
      canCancel: Boolean(id),
    });
  }
  // Soonest first; a row with no real time never jumps the queue.
  return rows.sort((a, b) => {
    if (a.nextRunAt === b.nextRunAt) return 0;
    if (a.nextRunAt === null) return 1;
    if (b.nextRunAt === null) return -1;
    return new Date(a.nextRunAt) - new Date(b.nextRunAt);
  });
}
