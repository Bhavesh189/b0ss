/**
 * Non-stop cycle — backend schedule rows must read junk-safe at source.
 * Scheduled hunts + scheduled messages coerce before render, but
 * toSchedule passed the stored row raw into /schedules,
 * /scheduled-messages, create/update responses and the agent tools:
 * object kind/title/prompt/cron/timezone/status reached clients as
 * stored, a path-like id/chatId/goalId went into routes as-is, junk
 * kind/status posed as a real schedule state, unbounded title/prompt
 * bloated every poll, and a junk stored nextRunAt/lastRunAt threw in
 * toISOString, 500ing the whole list. Mapper now applies the model /
 * frontend caps and closed sets; valid rows keep exact shapes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-schedule-junk-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { toSchedule } = await import('../src/services/scheduler.js');

const NEXT = new Date('2026-12-20T03:30:00.000Z');
const LAST = new Date('2026-12-19T03:30:00.000Z');
const valid = {
  sid: 'sch_abc123',
  kind: 'cron',
  title: 'Weekly recon',
  prompt: 'Check new subdomains',
  cron: '0 9 * * 1',
  timezone: 'Asia/Kolkata',
  chatId: 'chat_1',
  status: 'active',
  nextRunAt: NEXT,
  lastRunAt: LAST,
};

test('valid schedule rows keep exact shapes (cron, message, goal)', () => {
  assert.deepEqual(toSchedule(valid), {
    id: 'sch_abc123',
    kind: 'cron',
    title: 'Weekly recon',
    prompt: 'Check new subdomains',
    cron: '0 9 * * 1',
    cadenceLabel: null,
    timezone: 'Asia/Kolkata',
    chatId: 'chat_1',
    status: 'active',
    nextRunAt: NEXT.toISOString(),
    lastRunAt: LAST.toISOString(),
  });
  // Scheduled message: no cron/chat yet, never fired.
  assert.deepEqual(toSchedule({
    sid: 'msg_xyz', kind: 'message', title: 'hi', prompt: 'hi there',
    cron: null, timezone: 'UTC', chatId: null, status: 'active',
    nextRunAt: NEXT, lastRunAt: null,
  }), {
    id: 'msg_xyz', kind: 'message', title: 'hi', prompt: 'hi there',
    cron: null, cadenceLabel: null, timezone: 'UTC', chatId: null,
    status: 'active', nextRunAt: NEXT.toISOString(), lastRunAt: null,
  });
  // Goal run carries its goalId; legacy string dates still read.
  const goal = toSchedule({
    sid: 'gol_1', kind: 'goal', goalId: 'goal_abc', title: 'Ship it',
    prompt: '', timezone: 'Asia/Kolkata', chatId: null, status: 'paused',
    nextRunAt: NEXT.toISOString(), lastRunAt: undefined,
  });
  assert.equal(goal.goalId, 'goal_abc');
  assert.equal(goal.nextRunAt, NEXT.toISOString());
  assert.equal(goal.lastRunAt, null);
  assert.equal(goal.cron, null);
});

test('junk fields coerce inert, junk dates never throw', () => {
  const row = toSchedule({
    sid: '../../admin/feed/x',
    kind: { evil: 1 },
    title: ['T'],
    prompt: { evil: 1 },
    cron: 'whenever it feels like it really honestly',
    timezone: 'Mars/Base',
    chatId: '../chat',
    goalId: 'a/b',
    status: 'running-ish',
    nextRunAt: 'not-a-date',
    lastRunAt: { at: 1 },
  });
  assert.deepEqual(row, {
    id: '',
    kind: 'unknown',
    title: '',
    prompt: '',
    cron: null,
    cadenceLabel: null,
    timezone: 'Asia/Kolkata',
    chatId: null,
    status: 'paused', // frontend rule: junk never claims a next run
    nextRunAt: null,
    lastRunAt: null,
  });
  // Torn rows render inert instead of blanking the whole list.
  for (const junk of [null, undefined, 'x', 42, [], {}]) {
    const out = toSchedule(junk);
    assert.equal(out.id, '');
    assert.equal(out.status, 'paused');
    assert.equal(out.nextRunAt, null);
  }
  // Invalid Date objects and junk strings are null, never a RangeError.
  assert.equal(toSchedule({ ...valid, nextRunAt: new Date('junk') }).nextRunAt, null);
  assert.equal(toSchedule({ ...valid, lastRunAt: '2026-13-99T99:99:99Z' }).lastRunAt, null);
});

test('text capped at write limits, cron/timezone keep only real shapes', () => {
  const row = toSchedule({
    ...valid,
    title: 't'.repeat(900),
    prompt: 'p'.repeat(9000),
    cron: `0 9 * * ${'1,'.repeat(400)}1`,
    timezone: 'x'.repeat(200),
  });
  assert.equal(row.title.length, 200);
  assert.equal(row.prompt.length, 4000);
  // An overlong/invalid cron reads null, never a truncated fake cron.
  assert.equal(row.cron, null);
  assert.equal(row.timezone, 'Asia/Kolkata');
  // A real long-ish 5-field cron and a real zone pass exact.
  const ok = toSchedule({ ...valid, cron: '*/15 9-17 * * 1-5', timezone: 'America/New_York' });
  assert.equal(ok.cron, '*/15 9-17 * * 1-5');
  assert.equal(ok.timezone, 'America/New_York');
  // Exact title/prompt spacing is the user's words — never trimmed.
  const spaced = toSchedule({ ...valid, title: '  hi  ', prompt: '  keep  ' });
  assert.equal(spaced.title, '  hi  ');
  assert.equal(spaced.prompt, '  keep  ');
});

test('junk fuzz never throws and only safe ids survive', () => {
  const junk = [null, undefined, 0, '', 'x', [], {}, { sid: '../x' },
    { nextRunAt: 'junk' }, { nextRunAt: new Date('junk') },
    { kind: 'cron', status: 'active', sid: 'sch_ok-1', title: 't', prompt: 'p' },
    { timezone: 42 }, { cron: ['0 9 * * 1'] }, { chatId: 'a/b' }];
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let trial = 0; trial < 3000; trial += 1) {
    const base = junk[Math.floor(rand() * junk.length)];
    const row = toSchedule(base && typeof base === 'object' && !Array.isArray(base)
      ? { ...base, sid: junk[Math.floor(rand() * junk.length)]?.sid ?? base.sid }
      : base);
    assert.equal(typeof row.title, 'string');
    assert.ok(row.title.length <= 200);
    assert.ok(row.prompt.length <= 4000);
    if (row.id) assert.match(row.id, /^[A-Za-z0-9_-]{1,80}$/);
    if (row.chatId) assert.match(row.chatId, /^[A-Za-z0-9_-]{1,80}$/);
    assert.ok(['cron', 'reminder', 'goal', 'message', 'unknown'].includes(row.kind));
    assert.ok(['active', 'paused', 'done', 'cancelled'].includes(row.status));
    for (const at of [row.nextRunAt, row.lastRunAt]) {
      if (at !== null) assert.ok(!Number.isNaN(new Date(at).getTime()));
    }
  }
});
