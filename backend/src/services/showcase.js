/**
 * Feed — the public showcase of bugs B0SS found.
 *
 * Rules (Bhavesh, Dec 2026):
 *  - a bug appears ONLY after its platform report is publicly disclosed, and
 *    only after we verified that with the platform itself:
 *      HackerOne: the hacker API's report `disclosed_at` is set;
 *      Bugcrowd:  its hacker API has no disclosure field, so the public
 *                 disclosure page (bugcrowd.com/disclosures/<uuid>/…) is
 *                 fetched and must load and name the report;
 *  - credit goes to the B0SS agent, never to the user's name or account;
 *  - only public facts are shown: program, severity, title, a short timeline
 *    of how it was found (step kinds and platform milestones, no payloads,
 *    hosts or PoC), the disclosure date and the link to the public report;
 *  - the owner can opt a report out at any time; an admin can hide one.
 */
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { DisclosedFinding } from '../db/models/ops.js';
import { PlatformSubmission } from '../db/models/billing.js';
import { readEvents } from '../storage/eventLog.js';
import { safeFetch } from './scope.js';

export const AGENT_CREDIT = 'B0SS';
const PRIORITY = Object.assign(Object.create(null), { critical: 'P1', high: 'P2', medium: 'P3', low: 'P4', none: 'P5' });
const PLATFORM_NAME = Object.assign(Object.create(null), { hackerone: 'HackerOne', bugcrowd: 'Bugcrowd' });

// Hunt step kinds -> public, detail-free wording.
const STEP_WORDS = Object.assign(Object.create(null), {
  recon: 'Mapped the attack surface',
  scanning: 'Scanned the in-scope assets',
  searching: 'Researched the target',
  writing: 'Wrote up the finding',
});

// Platform milestones from activity types (H1 "activity-bug-triaged", Bugcrowd state changes).
const MILESTONES = [
  [/triag/i, 'Triaged by the program'],
  [/bounty/i, 'Bounty awarded'],
  [/resolv/i, 'Fixed by the program'],
];

// Same caps/tokens the frontend Feed/Admin rows enforce, applied at
// the source so no client receives a raw stored finding: ids land in
// the opt-out/hide routes, a junk verifiedVia must never pose as a
// verification, only real booleans hide/opt out, and only an https
// public link leaves the server.
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const SEVERITIES = new Set(['critical', 'high', 'medium', 'low', 'none']);
const PRIORITIES = new Set(['P1', 'P2', 'P3', 'P4', 'P5']);
const VERIFIED_VIA = new Set(['hackerone_api', 'bugcrowd_public_page']);

const rowOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const safeId = (v) => {
  const text = v && typeof v === 'object' && typeof v.toHexString === 'function'
    ? v.toHexString()
    : typeof v === 'string' ? v : '';
  return SAFE_SEGMENT.test(text) ? text : '';
};
const cappedText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const dateOrNull = (v) => {
  const when = v instanceof Date ? v : typeof v === 'string' ? new Date(v) : null;
  return when && !Number.isNaN(when.getTime()) ? when.toISOString() : null;
};
const publicLink = (v) => {
  if (typeof v !== 'string' || v.length > 2048 || /\s/.test(v)) return null;
  try {
    return new URL(v).protocol === 'https:' ? v : null;
  } catch {
    return null;
  }
};

export function toPublicItem(d) {
  const row = rowOf(d);
  const platform = PLATFORM_NAME[row.platform] ? row.platform : null;
  const severity = SEVERITIES.has(row.severity) ? row.severity : 'none';
  return {
    id: safeId(row._id),
    credit: AGENT_CREDIT,
    platform,
    platformName: PLATFORM_NAME[platform],
    program: cappedText(row.programName, 120),
    title: cappedText(row.title, 300),
    severity,
    priority: PRIORITIES.has(row.priority) ? row.priority : PRIORITY[severity],
    timeline: (Array.isArray(row.timeline) ? row.timeline : [])
      .map((t) => {
        const step = rowOf(t);
        return { at: dateOrNull(step.at), label: cappedText(step.label, 120) };
      })
      .filter((s) => s.label)
      .slice(0, 50),
    disclosedAt: dateOrNull(row.disclosedAt),
    publicUrl: publicLink(row.publicUrl),
  };
}

/** Opt-out/admin-hidden flags: only a real boolean counts. */
const withFlags = (d) => ({
  ...toPublicItem(d),
  optedOut: rowOf(d).optedOut === true,
  hiddenByAdmin: rowOf(d).hiddenByAdmin === true,
});

/** Builds the short "how it was found" timeline from real hunt + platform data. */
export async function buildTimeline(sub) {
  const out = [];
  if (sub.chatId) {
    const events = await readEvents(String(sub.userId), sub.chatId, 0).catch(() => []);
    const seen = new Set();
    const first = events.find((e) => e.type === 'user_message');
    if (first) out.push({ at: new Date(first.at), label: 'Hunt started' });
    for (const e of events) {
      const words = e.type === 'status' ? STEP_WORDS[e.data?.state] : null;
      if (words && !seen.has(words)) {
        seen.add(words);
        out.push({ at: new Date(e.at), label: words });
      }
    }
  }
  if (sub.createdAt) out.push({ at: new Date(sub.createdAt), label: 'Report drafted' });
  const submitted = (sub.activities ?? [])[0]?.at ?? sub.updatedAt;
  out.push({ at: new Date(submitted ?? Date.now()), label: `Submitted to ${PLATFORM_NAME[sub.platform]}` });
  for (const [re, label] of MILESTONES) {
    const hit = (sub.activities ?? []).find((a) => re.test(a.type ?? ''));
    if (hit) out.push({ at: new Date(hit.at), label });
  }
  if (sub.disclosedAt) out.push({ at: new Date(sub.disclosedAt), label: 'Publicly disclosed' });
  out.sort((a, b) => a.at - b.at);
  return out.slice(0, 10);
}

/** Creates/updates the Feed entry for a submission once disclosure is verified. */
export async function publishDisclosed(sub, { verifiedVia }) {
  if (!sub.disclosedAt || !sub.publicUrl) throw new Error('not disclosed');
  const timeline = await buildTimeline(sub);
  const doc = await DisclosedFinding.findOneAndUpdate(
    { submissionId: sub._id },
    {
      $set: {
        userId: sub.userId,
        platform: sub.platform,
        programName: sub.programName || sub.programHandle || '',
        title: sub.title,
        severity: sub.severity ?? 'none',
        priority: PRIORITY[sub.severity] ?? 'P5',
        timeline,
        disclosedAt: sub.disclosedAt,
        publicUrl: sub.publicUrl,
        verifiedVia,
        verifiedAt: new Date(),
      },
      $setOnInsert: { optedOut: Boolean(sub.feedOptOut), hiddenByAdmin: false },
    },
    { upsert: true, returnDocument: 'after' },
  );
  return doc;
}

/**
 * Reads a HackerOne report response and records the disclosure when the API
 * says it is public. Called from platform.refreshSubmission.
 */
export async function noteHackerOneDisclosure(sub, report) {
  const at = report?.data?.attributes?.disclosed_at;
  if (!at || sub.disclosedAt) return null;
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return null;
  const publicUrl = `https://hackerone.com/reports/${encodeURIComponent(sub.platformReportId)}`;
  const doc = await PlatformSubmission.findOneAndUpdate({ _id: sub._id }, { $set: { disclosedAt: when, publicUrl } }, { returnDocument: 'after' }).lean();
  return publishDisclosed(doc, { verifiedVia: 'hackerone_api' });
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Bugcrowd: verify a public disclosure page and publish. The page must be on
 * bugcrowd.com/disclosures/<uuid>, load with HTTP 200 and contain the
 * report's title (or its submission id).
 */
export async function verifyBugcrowdDisclosure(userId, submissionId, url) {
  const sub = await PlatformSubmission.findOne({ _id: submissionId, userId }).lean();
  if (!sub) throw errors.notFound('Report');
  if (sub.platform !== 'bugcrowd') throw errors.validation('HackerOne disclosures are checked automatically', { field: 'url' });
  const origin = (config.BUGCROWD_PUBLIC_ORIGIN || 'https://bugcrowd.com').replace(/\/$/, '');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw errors.validation('That is not a valid URL', { field: 'url' });
  }
  if (`${parsed.protocol}//${parsed.host}` !== origin || !/^\/disclosures\/[0-9a-f-]{36}(\/|$)/i.test(parsed.pathname)) {
    throw errors.validation('Use the public Bugcrowd disclosure link (bugcrowd.com/disclosures/…)', { field: 'url' });
  }
  // SSRF-pinned + streamed cap (Cycle 13); redirects are not followed.
  const res = await safeFetch(parsed.toString(), { headers: { Accept: 'text/html' }, timeoutMs: 15_000, maxBytes: 2_000_000, returnRedirects: true }).catch(() => null);
  if (!res || res.status < 200 || res.status >= 300) throw errors.validation('That disclosure page did not load. Is it public yet?', { field: 'url' });
  const html = res.text();
  const text = norm(html.replace(/<[^>]+>/g, ' '));
  const named = (sub.title && text.includes(norm(sub.title))) || (sub.platformReportId && html.includes(sub.platformReportId));
  if (!named) throw errors.validation('That page does not mention this report, so it was not published', { field: 'url' });
  const doc = await PlatformSubmission.findOneAndUpdate(
    { _id: sub._id },
    { $set: { disclosedAt: sub.disclosedAt ?? new Date(), publicUrl: parsed.toString() } },
    { returnDocument: 'after' },
  ).lean();
  return toPublicItem(await publishDisclosed(doc, { verifiedVia: 'bugcrowd_public_page' }));
}

const visible = { optedOut: false, hiddenByAdmin: false };

/**
 * Feed cursor: `<disclosedAt ISO>|<_id>`. The old cursor was the
 * timestamp alone with a strict $lt, so every item sharing the last
 * row's disclosedAt was skipped forever on the next page. A bare
 * timestamp cursor (old clients) keeps its old meaning. A torn
 * boundary row (junk date / non-hex id) encodes to null: paging
 * ends instead of 500'ing.
 */
export function encodeFeedCursor(row) {
  const at = dateOrNull(rowOf(row).disclosedAt);
  const id = safeId(rowOf(row)._id);
  return at && /^[a-f0-9]{24}$/i.test(id) ? `${at}|${id}` : null;
}
export function feedCursorFilter(before) {
  if (!before) return {};
  const [at, id] = String(before).split('|');
  const when = new Date(at);
  // A junk cursor date must never reach Mongo as an Invalid Date;
  // an epoch bound yields an empty page, so paging simply ends.
  if (Number.isNaN(when.getTime())) return { disclosedAt: { $lt: new Date(0) } };
  if (id && /^[a-f0-9]{24}$/i.test(id)) {
    return { $or: [{ disclosedAt: { $lt: when } }, { disclosedAt: when, _id: { $lt: id } }] };
  }
  return { disclosedAt: { $lt: when } };
}

export async function listPublicFeed({ limit = 30, before } = {}) {
  const size = Math.min(Math.max(1, Math.floor(Number(limit)) || 30), 100);
  const q = { ...visible, ...feedCursorFilter(before) };
  // One extra row tells us whether a next page exists, so an exactly-
  // full final page no longer hands out a cursor to an empty page.
  const rows = await DisclosedFinding.find(q).sort({ disclosedAt: -1, _id: -1 }).limit(size + 1).lean();
  const page = rows.slice(0, size);
  return {
    items: page.map(toPublicItem),
    nextCursor: rows.length > size ? encodeFeedCursor(page[page.length - 1]) : null,
  };
}

/** The signed-in user's view: the public feed plus their own disclosed reports with the opt-out switch. */
export async function listFeedForUser(userId, query = {}) {
  const pub = await listPublicFeed(query);
  const mineRows = await DisclosedFinding.find({ userId }).sort({ disclosedAt: -1 }).limit(100).lean();
  const mineIds = new Set(mineRows.map((d) => String(d._id)));
  const awaiting = await PlatformSubmission.countDocuments({ userId, platformReportId: { $ne: null }, disclosedAt: null });
  return {
    items: pub.items.map((i) => ({ ...i, mine: mineIds.has(i.id) })),
    nextCursor: pub.nextCursor,
    mine: mineRows.map((d) => ({ ...withFlags(d), submissionId: safeId(rowOf(d).submissionId) })),
    awaitingDisclosure: awaiting,
  };
}

export async function setOptOut(userId, itemId, optedOut) {
  const doc = await DisclosedFinding.findOneAndUpdate({ _id: itemId, userId }, { $set: { optedOut: Boolean(optedOut) } }, { returnDocument: 'after' }).lean();
  if (!doc) throw errors.notFound('Feed item');
  await PlatformSubmission.updateOne({ _id: doc.submissionId }, { $set: { feedOptOut: Boolean(optedOut) } });
  return withFlags(doc);
}

export async function adminListFeed() {
  const rows = await DisclosedFinding.find({}).sort({ disclosedAt: -1 }).limit(300).lean();
  return { items: rows.map((d) => ({ ...withFlags(d), verifiedVia: VERIFIED_VIA.has(rowOf(d).verifiedVia) ? d.verifiedVia : null })) };
}

export async function adminSetHidden(itemId, hidden) {
  const doc = await DisclosedFinding.findOneAndUpdate({ _id: itemId }, { $set: { hiddenByAdmin: Boolean(hidden) } }, { returnDocument: 'after' }).lean();
  if (!doc) throw errors.notFound('Feed item');
  return withFlags(doc);
}

/**
 * Disclosure happens weeks after a fix, so resolved HackerOne reports keep
 * being checked (every DISCLOSURE_POLL_HOURS) until they are disclosed.
 */
export async function pollDisclosures({ batch = 20 } = {}) {
  const hours = Number(config.DISCLOSURE_POLL_HOURS ?? 12);
  if (!hours) return 0;
  const due = new Date(Date.now() - hours * 3600_000);
  const subs = await PlatformSubmission.find({
    platform: 'hackerone',
    platformReportId: { $ne: null },
    disclosedAt: null,
    platformState: 'resolved', // open reports are covered by the normal triage poll
    $or: [{ disclosureCheckedAt: null }, { disclosureCheckedAt: { $lt: due } }],
  }).sort({ disclosureCheckedAt: 1 }).limit(batch);
  const { refreshSubmission } = await import('./platform.js');
  let checked = 0;
  for (const sub of subs) {
    await PlatformSubmission.updateOne({ _id: sub._id }, { $set: { disclosureCheckedAt: new Date() } });
    try {
      await refreshSubmission(String(sub.userId), sub);
      checked += 1;
    } catch (err) {
      logger.warn({ err: err.message }, 'disclosure check failed');
      if (err.code === 'rate_limited') break;
    }
  }
  return checked;
}
