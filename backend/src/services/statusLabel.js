/**
 * Live status titles for the avatar ("Scanning ports on api.example.com").
 *
 * Every tool call the agent makes is turned into a `status` event:
 *   { state, label, action }
 *   state  – coarse enum that drives the avatar animation (thinking, searching,
 *            scanning, recon, writing…), unchanged for older clients
 *   label  – short free-text title of THIS step, built from the tool name and
 *            its key arguments, max STATUS_LABEL_MAX characters
 *   action – the tool name, so the avatar can pick its per-action scene
 *
 * Labels are shown on screen, so they never carry secrets: URLs lose their
 * query string, fragment and user:password@, and anything that looks like a
 * token, key, password or long random string is replaced with "…".
 * Vault / approval tools only ever use a fixed phrase.
 */

import { redactSecrets, isSecretPathSegment } from '../lib/redact.js';

export const STATUS_LABEL_MAX = 60;

const SECRET_WORDS = /(pass(word)?|passwd|secret|token|api[-_]?key|apikey|auth|bearer|cookie|session|private[-_]?key|credential)/i;

/** Remove secrets from a short piece of user/model supplied text. */
export function redact(value) {
  let text = String(value ?? '');
  // URLs: keep host + path only.
  text = text.replace(/\b(https?|wss?|ftp):\/\/[^\s"'<>]+/gi, (url) => {
    try {
      const u = new URL(url);
      const path = u.pathname === '/' ? '' : u.pathname;
      return `${u.host}${path}`;
    } catch {
      return url.replace(/[?#].*$/, '').replace(/\/\/[^@/]+@/, '//');
    }
  });
  // Credential headers carry their secret past the first token
  // ("Cookie: a=…; b=…", Digest response=…): mask the whole value.
  text = text.replace(/\b(set-cookie|cookie|proxy-authorization|authorization)(\s*:\s*)[^\n]*/gi, '$1$2…');
  // Bare userinfo without a scheme ("admin:pass@host", curl -u) — the URL
  // pass above only sees scheme URLs.
  text = text.replace(/\b([\w.+-]+):([^\s/@:]+)@/g, '$1:…@');
  text = text.replace(/(--user|-u)(\s+|=)([^\s:]+):\S+/g, '$1$2$3:…');
  // Secret path segments ("/reset/<token>") in the host/path text left
  // above and in bare paths, via the shared segment rules so readable
  // routes ("/password/reset", "/orders") stay readable.
  text = text.replace(/[^\s"']*\/[^\s"']*/g, (token) => {
    const parts = token.split('/');
    let prev = '';
    return parts.map((part) => {
      if (!part) return part;
      let decoded = part;
      try { decoded = decodeURIComponent(part); } catch { /* keep raw */ }
      const secret = isSecretPathSegment(decoded, prev);
      prev = decoded;
      return secret ? '…' : part;
    }).join('/');
  });
  // key=value / key: value pairs whose key sounds secret.
  text = text.replace(/\b([\w.-]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/g, (all, key, sep) => (SECRET_WORDS.test(key) ? `${key}${sep}…` : all));
  // "Bearer xyz", "-p xyz", "--password xyz"
  text = text.replace(/\b(bearer|basic)\s+\S+/gi, '$1 …');
  text = text.replace(/(--?(p|pass|password|token|key|api-key|secret))(\s+|=)\S+/gi, '$1$3…');
  // Known token shapes and long random strings (JWT, ghp_, sk-, AKIA, hex/base64 blobs).
  text = text.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '…');
  text = text.replace(/\b(gh[pousr]_|github_pat_|sk-|sk_live_|sk_test_|rk_live_|xox[abpr]-|AKIA|AIza)[\w-]{6,}/g, '…');
  text = text.replace(/\b[A-Za-z0-9+_-]{32,}={0,2}/g, '…');
  // Shared layer last: JSON-quoted keys ({"password":"…"}), PEM blocks,
  // more token shapes, and the server's own exact secret values — the
  // label-only rules above missed all of those.
  text = redactSecrets(text).split('[redacted]').join('…');
  return text.replace(/\s+/g, ' ').trim();
}

/** Trim to the label budget on a word boundary, with an ellipsis. */
export function clip(text, max = STATUS_LABEL_MAX) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.:;-]+$/, '')}…`;
}

/** Host of a URL-ish string, or the string itself. */
function hostOf(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`).host;
  } catch {
    return redact(raw);
  }
}

/** Short "host/path" for a URL, no query. */
function pageOf(value) {
  return redact(String(value ?? '')).replace(/^www\./, '');
}

/** Last part of a file path. */
const fileOf = (value) => redact(String(value ?? '').split('/').filter(Boolean).pop() ?? '');

/** First word of a shell command plus its target-ish argument. */
function commandTitle(command) {
  const cmd = redact(command);
  const [bin, ...rest] = cmd.split(' ');
  const name = (bin ?? '').split('/').pop();
  const target = rest.reverse().find((part) => /[a-z0-9-]+\.[a-z]{2,}|\d+\.\d+\.\d+\.\d+/i.test(part) && !part.startsWith('-'));
  const known = Object.assign(Object.create(null), {
    nmap: 'Scanning ports',
    masscan: 'Scanning ports',
    naabu: 'Scanning ports',
    subfinder: 'Finding subdomains',
    amass: 'Mapping subdomains',
    httpx: 'Probing live hosts',
    ffuf: 'Fuzzing paths',
    gobuster: 'Brute-forcing paths',
    dirsearch: 'Brute-forcing paths',
    nuclei: 'Running nuclei checks',
    sqlmap: 'Testing SQL injection',
    curl: 'Requesting',
    wget: 'Downloading',
    dig: 'Looking up DNS',
    whois: 'Looking up whois',
    git: 'Running git',
    python3: 'Running a script',
    python: 'Running a script',
    node: 'Running a script',
  });
  const verb = known[name];
  if (verb) return target ? `${verb} on ${hostOf(target)}` : verb;
  return name ? `Running ${name}${target ? ` on ${hostOf(target)}` : ''}` : 'Running a command';
}

const PLATFORM_NAMES = Object.assign(Object.create(null), { hackerone: 'HackerOne', bugcrowd: 'Bugcrowd' });
const platformName = (p) => PLATFORM_NAMES[String(p ?? '').toLowerCase()] ?? '';

/** Tool → [state, label builder]. */
const TOOLS = Object.assign(Object.create(null), {
  web_search: ['searching', (a) => `Searching ${redact(a.query)}`],
  differential_test: ['scanning', (a) => `A/B testing ${pageOf(a.url)}`],
  http_fetch: ['searching', (a) => `${a.method && a.method !== 'GET' ? `Sending ${a.method} to` : 'Fetching'} ${pageOf(a.url)}`],
  verify_ownership: ['thinking', (a) => (a.check ? `Checking ownership of ${hostOf(a.domain)}` : `Setting up ownership check for ${hostOf(a.domain)}`)],
  dns_lookup: ['recon', (a) => `Looking up DNS for ${hostOf(a.host)}`],
  subdomain_enum: ['recon', (a) => `Finding subdomains of ${hostOf(a.domain)}`],
  port_scan: ['scanning', (a) => `Scanning ports on ${hostOf(a.host)}`],
  http_probe: ['scanning', (a) => `Probing ${hostOf(a.target)}`],
  tls_check: ['scanning', (a) => `Checking TLS on ${hostOf(a.host)}`],
  browser_open: ['searching', (a) => `Browsing ${pageOf(a.url)}`],
  run_command: ['scanning', (a) => commandTitle(a.command ?? a.cmd ?? '')],
  memory_search: ['thinking', (a) => (a.query ? `Recalling ${redact(a.query)}` : 'Recalling past notes')],
  read_past_messages: ['thinking', () => 'Reading earlier messages'],
  list_past_jobs: ['thinking', () => 'Checking past work'],
  hunt_steps: ['thinking', () => 'Looking back at earlier steps'],
  list_hunts: ['thinking', () => 'Looking through past hunts'],
  read_hunt: ['thinking', () => 'Reading a past hunt'],
  list_library: ['thinking', () => 'Checking your Library'],
  armory_status: ['thinking', () => 'Checking Armory'],
  list_feed: ['thinking', () => 'Reading the Feed'],
  get_my_settings: ['thinking', () => 'Checking your settings'],
  list_device_voices: ['thinking', () => 'Checking voices on your device'],
  set_voice: ['thinking', () => 'Changing my voice'],
  task_list: ['thinking', () => 'Reviewing the plan'],
  task_update: ['thinking', (a) => (a.title ? `Plan: ${redact(a.title)}` : 'Updating the plan')],
  file_read: ['writing', (a) => `Reading ${fileOf(a.path)}`],
  file_write: ['writing', (a) => `Writing ${fileOf(a.path)}`],
  list_dir: ['writing', (a) => (a.path ? `Looking in ${fileOf(a.path) || 'workspace'}` : 'Looking at files')],
  share_file: ['writing', (a) => `Sharing ${a.name ? redact(a.name) : fileOf(a.path)}`],
  write_report: ['writing', (a) => (a.title ? `Writing report: ${redact(a.title)}` : 'Writing report')],
  check_disclosure: ['thinking', () => 'Checking public disclosure'],
  list_programs: ['recon', (a) => `Finding ${platformName(a.platform) || 'bug bounty'} programs`],
  find_programs: ['recon', (a) => `Finding ${platformName(a.platform) || 'bug bounty'} programs${a.query && a.query !== 'any' ? ` for ${redact(a.query)}` : ''}`],
  get_program_scope: ['recon', (a) => `Reading ${platformName(a.platform) || ''} scope${a.handle || a.program ? ` for ${redact(a.handle ?? a.program)}` : ''}`.replace('  ', ' ')],
  verify_program: ['recon', () => 'Checking the program and its scope'],
  platform_login: ['thinking', () => 'Checking your saved login'],
  request_approval: ['thinking', () => 'Waiting for your approval'],
  request_vault_secret: ['thinking', () => 'Needs a key from you (Secure Vault)'],
  request_platform_connect: ['thinking', (a) => `Needs ${platformName(a.platform) || 'a platform'} connected`],
  spawn_subagent: ['thinking', (a) => (a.title ? `Starting sub-agent: ${redact(a.title)}` : 'Starting a sub-agent')],
  create_schedule: ['thinking', (a) => (a.title ? `Scheduling ${redact(a.title)}` : 'Setting up a schedule')],
  set_reminder: ['thinking', (a) => (a.note ? `Reminder: ${redact(a.note)}` : 'Setting a reminder')],
  list_schedules: ['thinking', () => 'Checking schedules'],
  cancel_schedule: ['thinking', () => 'Cancelling a schedule'],
  react_to_message: ['thinking', () => 'Reacting'],
  create_goal: ['thinking', (a) => (a.title ? `New goal: ${redact(a.title)}` : 'Setting a goal')],
  update_goal: ['thinking', () => 'Updating a goal'],
  list_goals: ['thinking', () => 'Checking goals'],
  complete_goal: ['thinking', () => 'Goal done'],
  add_graph_node: ['recon', (a) => (a.type === 'finding' ? `Logging finding: ${redact(a.label)}` : `Mapping ${redact(a.label)}`)],
  link_findings: ['thinking', () => 'Linking findings'],
  propose_chain: ['writing', (a) => (a.title ? `Chaining: ${redact(a.title)}` : 'Proposing a bug chain')],
});

/**
 * Tools that are not real "work" steps (an emoji reaction). The agent loop
 * emits no status / tool-chip events for them, so the avatar and status line
 * don't flash a step the user would read as noise.
 */
export const QUIET_TOOLS = new Set(['react_to_message', 'mark_asset_blocked']);
export const isQuietTool = (name) => QUIET_TOOLS.has(String(name ?? ''));

/** Readable fallback for tools without a builder: "submit_report" → "Submit report". */
function genericTitle(name) {
  const words = String(name ?? '').replace(/[_-]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Working…';
}

/**
 * Status for one tool call.
 * @param {string} name tool name
 * @param {object|string} args tool arguments (object or JSON string)
 * @returns {{ state: string, label: string, action: string }}
 */
export function toolStatus(name, args) {
  let parsed = args;
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args || '{}');
    } catch {
      parsed = {};
    }
  }
  parsed = parsed && typeof parsed === 'object' ? parsed : {};
  const entry = TOOLS[name];
  let label;
  try {
    label = entry ? entry[1](parsed) : genericTitle(name);
  } catch {
    label = genericTitle(name);
  }
  label = clip(redact(label).replace(/\s+(on|for|to|:)\s*$/i, '')) || 'Working…';
  return { state: entry ? entry[0] : 'thinking', label, action: String(name ?? '') };
}

/** Title for the turn as a whole, from the user's message ("Hunting on example.com"). */
export function turnStatus(userText) {
  const text = String(userText ?? '');
  const url = text.match(/\b(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:][^\s]*)?/i);
  if (url && /hunt|scan|recon|test|check|bug|vuln|pentest|target/i.test(text)) return { state: 'thinking', label: clip(`Hunting on ${url[1].toLowerCase()}`), action: 'think' };
  return { state: 'thinking', label: 'Thinking…', action: 'think' };
}
