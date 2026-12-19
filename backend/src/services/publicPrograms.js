/**
 * Hunting without a connector (Bhavesh, 2026-12-03).
 *
 * The user pastes a program link (HackerOne, Bugcrowd, YesWeHack, Intigriti or
 * a company's own security / VDP page). B0SS reads the PUBLIC program data, no
 * account needed, and checks the program is real, open and lets anyone test:
 *   - public (not private / invite-only), accepting reports, not paused/closed;
 *   - it lists in-scope assets.
 * The verified scope (in-scope AND out-of-scope assets, plus the rules) is
 * saved as THAT hunt's scope. scope.js then lets the hunt's testing tools
 * touch those in-scope assets, and never the out-of-scope ones. Nothing is
 * verified -> nothing is saved -> nothing can be tested (the one guardrail).
 *
 * Readers (all public, read-only):
 *   HackerOne  POST https://hackerone.com/graphql   team(handle) { state, submission_state, structured_scopes, policy }
 *   Bugcrowd   GET  https://bugcrowd.com/engagements/<code>  -> changelog/<uuid>.json  (brief + scope)
 *   YesWeHack  GET  https://api.yeswehack.com/programs/<slug>
 *   Intigriti  GET  https://app.intigriti.com/api/core/public/programs  (status only; the scope
 *              API needs an account, so an Intigriti link is checked but not hunted yet)
 *   Other      the security / VDP page itself (+ /.well-known/security.txt)
 */
import { safeFetch, hostOf } from './scope.js';
import { userData } from '../storage/userData.js';
import { normalizeBountyRange, normalizeMaxSeverity } from './huntPriority.js';

const RULES_MAX = 6000;
const UA = { 'User-Agent': 'B0SS-program-check (+https://hackwithai.xyz)', Accept: 'application/json, text/html;q=0.9' };

/** Test hook: replace the network. fn(url, { method, headers, body }) -> { status, text() } */
let fetchImpl = (url, opts = {}) => safeFetch(url, { ...opts, headers: { ...UA, ...(opts.headers ?? {}) }, timeoutMs: 15000, maxBytes: 4_000_000 });
export function setProgramFetch(fn) {
  fetchImpl = fn ?? ((url, opts = {}) => safeFetch(url, { ...opts, headers: { ...UA, ...(opts.headers ?? {}) }, timeoutMs: 15000, maxBytes: 4_000_000 }));
}

async function getJson(url, opts) {
  const res = await fetchImpl(url, opts);
  if (res.status === 404) return { status: 404, data: null };
  if (res.status >= 400) return { status: res.status, data: null };
  try {
    return { status: res.status, data: JSON.parse(res.text()) };
  } catch {
    return { status: res.status, data: null };
  }
}

/** Which platform a link belongs to, and the program's handle there. */
export function parseProgramUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim().includes('://') ? String(raw).trim() : `https://${String(raw ?? '').trim()}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const parts = url.pathname.split('/').filter(Boolean);
  if (host === 'hackerone.com' && parts[0] && !['reports', 'hacktivity', 'directory', 'users', 'settings', 'bugs', 'opportunities'].includes(parts[0])) {
    return { platform: 'hackerone', handle: parts[0], url: `https://hackerone.com/${parts[0]}` };
  }
  if (host === 'bugcrowd.com' && parts.length) {
    const code = parts[0] === 'engagements' ? parts[1] : parts[0];
    if (code && !['programs', 'researchers', 'login', 'user', 'crowdstream'].includes(code)) return { platform: 'bugcrowd', handle: code, url: `https://bugcrowd.com/engagements/${code}` };
  }
  if ((host === 'yeswehack.com' || host === 'app.yeswehack.com') && parts[0] === 'programs' && parts[1]) {
    return { platform: 'yeswehack', handle: parts[1], url: `https://yeswehack.com/programs/${parts[1]}` };
  }
  if (host === 'app.intigriti.com' || host === 'intigriti.com') {
    const i = parts.indexOf('programs');
    if (i !== -1 && parts[i + 1] && parts[i + 2]) return { platform: 'intigriti', company: parts[i + 1], handle: parts[i + 2], url: `https://app.intigriti.com/programs/${parts[i + 1]}/${parts[i + 2]}` };
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  return { platform: 'vdp', handle: host, url: url.toString() };
}

const clip = (s, n = RULES_MAX) => String(s ?? '').replace(/\r/g, '').trim().slice(0, n);
const asset = (identifier, assetType = 'url', extra = {}) => ({ identifier: String(identifier).trim(), assetType: String(assetType || 'url').toLowerCase(), ...extra });
// Economics are tri-state: an explicit platform boolean is preserved, a
// missing field is unknown (null) — never inferred from policy text.
const tri = (v) => (typeof v === 'boolean' ? v : null);
/** Only assets B0SS can reach over the network become testable hosts (no apps / hardware / "other"). */
const NETWORK_TYPES = new Set(['url', 'wildcard', 'cidr', 'api', 'ip_address', 'website', 'web-application', 'web', 'domain', 'other']);
const isHostLike = (id) => /^(https?:\/\/)?(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(String(id)) || /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(id) || /^[0-9a-f:]+\/\d{1,3}$/i.test(String(id));
function networkOnly(list) {
  // Cycle 13 asset-exact: preserve scheme/port/path exactly as the
  // program named them — stripping them widened scope to the whole host.
  return list.filter((a) => NETWORK_TYPES.has(a.assetType) && isHostLike(a.identifier))
    .map((a) => ({ ...a, identifier: String(a.identifier).trim() }));
}

/* ---------------------------------------------------------------- readers */

async function readHackerOne({ handle, url }) {
  const query = `query($h:String!){team(handle:$h){handle name url state submission_state offers_bounties policy structured_scopes(first:200){edges{node{asset_identifier asset_type eligible_for_submission eligible_for_bounty max_severity instruction}}}}}`;
  const { status, data } = await getJson('https://hackerone.com/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables: { h: handle } }) });
  const team = data?.data?.team;
  if (!team) return { ok: false, code: status >= 400 && status !== 404 ? 'unreachable' : 'not_found', reason: status >= 400 && status !== 404 ? `HackerOne did not answer (HTTP ${status}).` : `No public HackerOne program called "${handle}".` };
  const scopes = (team.structured_scopes?.edges ?? []).map((e) => e.node);
  const toAsset = (s) => asset(s.asset_identifier, s.asset_type, { maxSeverity: normalizeMaxSeverity(s.max_severity), instruction: clip(s.instruction, 400), eligibleForBounty: tri(s.eligible_for_bounty) });
  return {
    ok: true,
    platform: 'hackerone',
    handle: team.handle,
    name: team.name,
    url: team.url || url,
    isPublic: team.state === 'public_mode',
    accepting: team.submission_state === 'open',
    offersBounties: tri(team.offers_bounties),
    state: `${team.state}/${team.submission_state}`,
    inScope: scopes.filter((s) => s.eligible_for_submission).map(toAsset),
    outOfScope: scopes.filter((s) => !s.eligible_for_submission).map(toAsset),
    rules: clip(team.policy),
  };
}

async function readBugcrowd({ handle, url }) {
  const page = await fetchImpl(`https://bugcrowd.com/engagements/${encodeURIComponent(handle)}`);
  if (page.status === 404) return { ok: false, code: 'not_found', reason: `No public Bugcrowd engagement called "${handle}".` };
  if (page.status >= 400) return { ok: false, code: page.status === 403 || page.status === 401 ? 'private' : 'unreachable', reason: page.status === 403 || page.status === 401 ? 'This Bugcrowd engagement is private or needs you to be invited.' : `Bugcrowd did not answer (HTTP ${page.status}).` };
  const html = page.text();
  const link = html.match(new RegExp(`/engagements/${handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/changelog/[a-f0-9-]{36}`, 'i'))?.[0];
  if (!link) return { ok: false, code: 'private', reason: 'Bugcrowd shows no public brief for this engagement (it may be private, invite-only or closed).' };
  const { data } = await getJson(`https://bugcrowd.com${link}.json`);
  const d = data?.data;
  if (!d) return { ok: false, code: 'unreachable', reason: 'Could not read the Bugcrowd program brief.' };
  const groups = d.scope ?? [];
  const pick = (inScope) => groups.filter((g) => Boolean(g.inScope) === inScope).flatMap((g) => (g.targets ?? []).map((t) => asset(t.uri || t.name, t.category === 'api' ? 'api' : t.category === 'website' ? 'url' : t.category || 'url', { instruction: clip(t.description, 300) })));
  const participation = d.engagementConfiguration?.participation ?? d.engagement?.participation ?? null;
  const state = d.engagement?.state ?? null;
  return {
    ok: true,
    platform: 'bugcrowd',
    handle,
    name: d.brief?.name ?? d.engagement?.name ?? handle,
    url,
    isPublic: participation ? participation === 'open' : true,
    accepting: state ? ['in_progress', 'live', 'active'].includes(state) : true,
    offersBounties: groups.some((g) => g.rewardRange && Object.keys(g.rewardRange).length) ? true : null,
    state: `${state ?? '?'}/${participation ?? '?'}`,
    inScope: pick(true),
    outOfScope: pick(false),
    rules: clip([d.brief?.description, d.brief?.targetsOverview, d.brief?.additionalInformation].filter(Boolean).join('\n\n')),
  };
}

async function readYesWeHack({ handle, url }) {
  const { status, data } = await getJson(`https://api.yeswehack.com/programs/${encodeURIComponent(handle)}`);
  if (!data || data.code) return { ok: false, code: status === 401 || status === 403 ? 'private' : 'not_found', reason: status === 401 || status === 403 ? 'This YesWeHack program is private.' : `No public YesWeHack program called "${handle}".` };
  const typeOf = (t) => (/api/i.test(t) ? 'api' : /ip/i.test(t) ? 'cidr' : 'url');
  return {
    ok: true,
    platform: 'yeswehack',
    handle: data.slug ?? handle,
    name: data.title ?? handle,
    url,
    isPublic: data.public !== false,
    accepting: !data.disabled && !data.archived,
    offersBounties: tri(data.bounty),
    state: `${data.status ?? '?'}${data.disabled ? '/disabled' : ''}${data.archived ? '/archived' : ''}`,
    inScope: (data.scopes ?? []).map((s) => asset(s.scope, typeOf(s.scope_type), { maxSeverity: normalizeMaxSeverity(s.asset_value) })),
    outOfScope: (data.out_of_scope ?? []).map((s) => asset(typeof s === 'string' ? s : s.scope ?? '', 'url')),
    rules: clip(data.rules),
  };
}

async function readIntigriti({ company, handle, url }) {
  const { data } = await getJson('https://app.intigriti.com/api/core/public/programs');
  const p = Array.isArray(data) ? data.find((x) => x.handle === handle && (!company || x.companyHandle === company)) : null;
  if (!p) return { ok: false, code: 'not_found', reason: `No public Intigriti program "${company}/${handle}".` };
  // Intigriti's public list has status but not the asset list; its scope API needs an account.
  return {
    ok: true,
    platform: 'intigriti',
    handle,
    name: p.name,
    url,
    isPublic: true, // it is in Intigriti's public list
    accepting: p.status === 3,
    offersBounties: p.maxBounty?.value ? true : null,
    state: `status ${p.status}`,
    inScope: [],
    outOfScope: [],
    rules: clip(p.description, 1500),
    scopeNote: "Intigriti's public data has no asset list (its scope needs an Intigriti login), so B0SS can't read the scope yet.",
  };
}

const VDP_WORDS = /(vulnerability disclosure|bug bounty|responsible disclosure|coordinated disclosure|security researchers?|safe harbou?r|report a (security )?vulnerabilit)/i;
const HOST_RE = /\b(\*\.)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})\b/gi;
const COMPOUND_TLDS = new Set(['co.uk', 'co.in', 'com.au', 'co.jp', 'com.br', 'co.nz', 'org.uk', 'ac.in', 'gov.in', 'net.in', 'org.in']);
export function baseDomain(host) {
  const labels = String(host).toLowerCase().split('.');
  const two = labels.slice(-2).join('.');
  return COMPOUND_TLDS.has(two) ? labels.slice(-3).join('.') : two;
}
const htmlToText = (html) => String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<br\s*\/?>|<\/(p|li|h\d|div|tr)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ');

async function readVdp({ url }) {
  const page = await fetchImpl(url).catch(() => null);
  if (!page || page.status >= 400) return { ok: false, code: 'unreachable', reason: `The page could not be opened${page ? ` (HTTP ${page.status})` : ''}.` };
  const text = htmlToText(page.text());
  const host = hostOf(url);
  const base = baseDomain(host);
  const securityTxt = await fetchImpl(`https://${host}/.well-known/security.txt`).then((r) => (r.status < 400 ? r.text().slice(0, 4000) : '')).catch(() => '');
  const isPolicy = VDP_WORDS.test(text) || /^\s*(contact|policy):/im.test(securityTxt);
  if (!isPolicy) return { ok: false, code: 'not_a_program', reason: 'This page does not look like a bug bounty or vulnerability disclosure policy, so it does not authorise testing.' };
  // Assets the policy names. Only the company's own domain counts (a link to
  // a CDN or to HackerOne is not scope). Anything after "out of scope" is out.
  const split = text.search(/out[\s-]+of[\s-]+scope|not in scope|excluded/i);
  const before = split === -1 ? text : text.slice(0, split);
  const after = split === -1 ? '' : text.slice(split);
  const named = (chunk) => [...new Set([...chunk.matchAll(HOST_RE)].map((m) => `${m[1] ?? ''}${m[2]}`.toLowerCase()))].filter((h) => baseDomain(h.replace(/^\*\./, '')) === base && !/\.(png|jpe?g|svg|css|js|pdf)$/.test(h));
  const out = named(after);
  const inScope = named(before).filter((h) => !out.includes(h));
  const title = text.match(/\S[^\n]{3,80}/)?.[0]?.trim() ?? host;
  return {
    ok: true,
    platform: 'vdp',
    handle: host,
    name: title,
    url,
    isPublic: true,
    accepting: true,
    offersBounties: null, // policy text is never parsed for economics
    state: 'policy page',
    inScope: inScope.map((h) => asset(h, h.startsWith('*.') ? 'wildcard' : 'url')),
    outOfScope: out.map((h) => asset(h, h.startsWith('*.') ? 'wildcard' : 'url')),
    rules: clip(text, RULES_MAX),
    scopeNote: inScope.length ? 'Read from the company\'s own policy page; only the hosts it names are in scope.' : 'The policy page does not name any assets, so there is nothing B0SS may test yet.',
  };
}

const READERS = Object.assign(Object.create(null), { hackerone: readHackerOne, bugcrowd: readBugcrowd, yeswehack: readYesWeHack, intigriti: readIntigriti, vdp: readVdp });

/**
 * Reads + verifies one program link. Returns
 *   { ok: true, program }                     verified: public, open, has testable in-scope assets
 *   { ok: false, code, reason, program? }     not verified: B0SS must NOT hunt; tell the user why
 */
export async function verifyProgram(link) {
  const parsed = parseProgramUrl(link);
  if (!parsed) return { ok: false, code: 'bad_link', reason: 'That does not look like a program link.' };
  let read;
  try {
    read = await READERS[parsed.platform](parsed);
  } catch (err) {
    return { ok: false, code: 'unreachable', reason: `Could not read the program page (${err.message?.slice(0, 120) ?? 'error'}).` };
  }
  if (!read.ok) return read;
  const program = { ...read, inScope: networkOnly(read.inScope), outOfScope: networkOnly(read.outOfScope), otherInScope: read.inScope.filter((a) => !networkOnly([a]).length).map((a) => `${a.identifier} (${a.assetType})`).slice(0, 20) };
  if (!program.isPublic) return { ok: false, code: 'private', reason: 'This program is private or invite-only. You need to be enrolled in it (link the platform in Armory once you are).', program: summary(program) };
  if (!program.accepting) return { ok: false, code: 'closed', reason: `This program is not accepting reports right now (${program.state}).`, program: summary(program) };
  if (!program.inScope.length) return { ok: false, code: 'no_scope', reason: program.scopeNote ?? 'The program lists no web / API / network assets B0SS can test.', program: summary(program) };
  return { ok: true, program };
}

/** A short version for the agent and the reply (no huge rules text). */
export function summary(p) {
  return {
    platform: p.platform,
    name: p.name,
    url: p.url,
    offersBounties: p.offersBounties,
    inScope: p.inScope.slice(0, 40).map((a) => a.identifier + (a.maxSeverity ? ` (max ${a.maxSeverity})` : '')),
    inScopeCount: p.inScope.length,
    outOfScope: p.outOfScope.slice(0, 40).map((a) => a.identifier),
    outOfScopeCount: p.outOfScope.length,
    otherInScope: p.otherInScope ?? [],
    rulesExcerpt: clip(p.rules, 1500),
  };
}

/* ------------------------------------------------- the hunt's own scope */

const store = (userId) => userData(userId).huntScopes;

/** Saves a verified program as this hunt's scope (one program per hunt; a new link replaces it). */
export async function saveHuntScope(userId, chatId, program) {
  const record = {
    id: String(chatId),
    platform: program.platform,
    handle: program.handle,
    name: program.name,
    url: program.url,
    // Economics (Cycle 4): offersBounties tri-state preserved; bountyRange
    // only when it arrived as a verified, normalised range (normally null
    // for public readers) — never parsed out of the rules/policy text.
    offersBounties: tri(program.offersBounties),
    bountyRange: normalizeBountyRange(program.bountyRange),
    inScope: (program.inScope ?? []).map((a) => ({
      ...a,
      maxSeverity: normalizeMaxSeverity(a.maxSeverity),
      eligibleForBounty: tri(a.eligibleForBounty),
    })),
    outOfScope: program.outOfScope,
    rules: program.rules,
    verifiedAt: new Date().toISOString(),
  };
  await store(userId).update((items) => {
    const i = items.findIndex((x) => x.id === record.id);
    if (i === -1) items.push(record);
    else items[i] = record;
  });
  // One scope source per hunt: this program is the binding.
  await userData(userId).huntBindings.update((items) => {
    const binding = { id: String(chatId), kind: 'program', platform: program.platform, handle: program.handle ?? null, name: program.name, boundAt: record.verifiedAt };
    const i = items.findIndex((x) => x.id === binding.id);
    if (i === -1) items.push(binding);
    else items[i] = binding;
  });
  return record;
}

export async function getHuntScope(userId, chatId) {
  if (!chatId) return null;
  return store(userId).get(String(chatId));
}

export async function deleteHuntScope(userId, chatId) {
  await store(userId).update((items) => {
    const i = items.findIndex((x) => x.id === String(chatId));
    if (i !== -1) items.splice(i, 1);
  });
  await userData(userId).huntBindings.update((items) => {
    const i = items.findIndex((x) => x.id === String(chatId) && x.kind === 'program');
    if (i !== -1) items.splice(i, 1);
  });
}
