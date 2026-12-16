/**
 * Hunt entry intent (Cycle 12): "hack kar de" should just start the
 * non-stop hunt — Bhavesh should not have to find a toggle first.
 *
 * Rules (pure, code-decided, never model text):
 *  - An explicit toggle always wins: nonStop === true forces on,
 *    nonStop === false is the user's explicit off and beats every
 *    phrase below (the client sends the boolean only once the user
 *    touches the toggle; untouched = undefined = "you decide").
 *  - Default-ON needs BOTH halves, never one alone:
 *      1. a genuine hunt command — an imperative aimed at the hunt
 *         ("hack kar de", "pentest karo", "hack this program",
 *         "non-stop hunt chalao"), and
 *      2. verified scope/target context FOR THIS HUNT — its verified
 *         program/binding, its resolved in-scope assets, or a target
 *         named in the message that matches that scope asset-exactly.
 *    A command naming a DIFFERENT target/program than this hunt's
 *    verified scope never defaults ON (Cycle 18): "hack kar de
 *    evil.com" in a hunt verified for acme.com is a normal turn, so
 *    the agent can verify/rebind first instead of non-stopping the
 *    wrong program. A program link likewise counts only when it IS
 *    this hunt's already-verified program — a fresh link is verified
 *    in a normal turn first, never non-stopped sight unseen.
 *    A command with no scope context stays a normal turn: the agent
 *    verifies the program/target first (scope gates are unchanged),
 *    and the next command — now with context — defaults ON.
 *  - Flows that already have their own semantics never default ON:
 *    answering the Start hunt / Not now buttons (a system-generated
 *    reply, not a typed command), program-link messages still
 *    awaiting that choice, specialist/sub-agent requests (a normal
 *    turn spawns and merges them), and messages labelled as a test
 *    ("budget test hunt on …", "hunter team test …") — those run
 *    exactly as they did before Cycle 12 unless the toggle says so.
 *  - A verified program for THIS hunt + a short go-ahead ("chalao",
 *    "shuru karo", "go") also defaults ON. Generic verbs alone
 *    ("test", "scan", "start", "continue the hunt") never do: they
 *    appear in ordinary chat far too often.
 *  - Ambiguous ordinary chat never triggers: questions about hacking,
 *    "how to hack", explanations, hackathons, life hacks, past-tense
 *    stories, quoted phrases, negations ("hack mat kar", "don't hunt").
 *    Negated STOP is an affirmation, not a negation (Cycle 18):
 *    "don't stop, hack kar de", "rukna mat", "band nahi karna" keep
 *    the hunt going; only negating the hunt itself blocks.
 *  - This only decides the MODE. Scope verification, the free-message
 *    gate and test-mode gates are untouched, and the one free message
 *    never goes non-stop.
 */
import { POOL_CAPS } from './huntPool.js';

export const HUNT_OPTION_CAPS = Object.freeze({
  // Per-hunt budget cap (tokens). Floor = one useful worker slice;
  // ceiling keeps a typo from reserving the whole balance forever.
  budgetCapMinTokens: 1500,
  budgetCapMaxTokens: 10_000_000,
  // Worker-count cap can only narrow the hard pool cap, never widen it.
  workerCapMin: 1,
  workerCapMax: POOL_CAPS.maxWorkers,
});

const normalize = (text) => String(text ?? '')
  .toLowerCase()
  .replace(/[‘’]/g, "'")
  .replace(/\s+/g, ' ')
  .trim();

// "Don't stop" affirms the hunt (Cycle 18): strip negated-stop phrases
// BEFORE negation matching, or "don't stop, hack kar de" / "rukna mat,
// hack karo" / "band nahi karna" read as negations and block the very
// command they urge on. Only a negation aimed at the hunt itself blocks.
const KEEP_GOING = [
  /\b(don'?t|do not|never|mat|nahi|nahin)\s+(stop|rukna|ruk|band)(\s+(karna|karo|kar|hona|hai))?\b/g,
  /\b(stop|rukna|band)\s+(mat|nahi|nahin)(\s+(karna|karo|kar|hai))?\b/g,
];
const stripKeepGoing = (text) => KEEP_GOING.reduce((t, re) => t.replace(re, ' '), text)
  .replace(/\s+/g, ' ').trim();

// Negation / explicit-off phrases beat any hunt verb in the same message.
// don't/do-not/never only negate when aimed at a hunt verb (or standing
// as "don't" + verb); a bare "don't stop" was stripped above.
const NEGATION = /\b(hack|hunt|pentest|hunting|test)\s+(mat|nahi|nahin|na)\b|\b(mat|nahi|nahin)\s+(hack|hunt|pentest|chalao|shuru)\b|\b(don'?t|do not|never)\s+(hack|hunt|pentest|test|start|run|touch)\b|\b(hack|hunt|pentest|hunting)\s+(band karo|band kar do|band kar|rok do|roko)\b|\b(band karo|band kar do|ruk ja|ruk jao|rok do)\b|(?<!non[- ])\bstop\b[^.]{0,30}\b(hack|hunt|pentest|non[- ]?stop)\b|\bnon[- ]?stop\s+(off|band|mat)\b|\bnormal chat\b|\bjust chat\b|\bsirf chat\b/;

// Questions / discussion about hacking are ordinary chat, not commands.
const DISCUSSION = /^(what|why|how|when|where|which|who|kya|kaise|kyun|kyu|kab|kaun)\b|\b(explain|samjhao|samjha|meaning|matlab|definition|tutorial|seekhna|learn|learning|course|interview|hackathon|life hack|hacked (yesterday|last|my)|bug bounty (kya|what|kaise|how))\b|\bhow (to|do i|does)\b[^.]{0,40}\b(hack|pentest|hunt)\b/;

// Specialist / sub-agent requests are normal turns: the parent spawns
// the helper, merges its summary and answers. Defaulting those to
// non-stop replaced the parent's reply with a supervisor summary and
// buried the specialist's result under dozens of worker intents.
const SPECIALIST_REQUEST = /\b(sub[- ]?agents?|specialists?|helper agents?)\b/;

// The Start hunt / Not now buttons send these exact system-generated
// replies. Clicking one starts the pre-Cycle-12 normal hunt turn; it
// is not a typed non-stop command (the toggle still forces it on).
const BUTTON_REPLY = /^(start the hunt|start hunt|not now)[.!]?$/;

// A message labelled as a test/demo run ("budget test hunt on …")
// is a bounded normal turn, not an open-ended hunt — unless it is the
// imperative "program ko test karo" form handled by STRONG below.
const TEST_LABEL = /\b(test|demo)\b/;
const IMPERATIVE_TEST = /\b(program|target|site|website|app|domain|url|link)\s+(ko\s+)?(test|scan)\s+(karo|kar de|kar do|kar)\b|\b(test|scan)\s+(karo|kar de|kar do)\b[^.]{0,30}\b(program|target|site|website|app|domain|isko|ise)\b/;

// Strong commands: an imperative hunt verb aimed at a target/program,
// or the Hinglish "kar de/karo/do" command form. Bare nouns and
// generic verbs ("test hunt", "scan subdomains", "continue the hunt")
// deliberately do not match.
const STRONG = [
  /\b(hack|hunt|pentest)\s+(kar de|kar do|karo|kar|de|do|karde|kardo)\b/,
  /\b(kar de|kar do|karo)\s+(hack|hunt|pentest)\b/,
  IMPERATIVE_TEST,
  /\b(start|begin|launch|shuru karo|shuru kar|chalao|chala do)\b[^.]{0,30}\b(hunt|hunting|hack|pentest)\b/,
  /\b(hunt|hacking|pentest)\s+(shuru|start|chalao)\b/,
  /\b(hack|hunt|pentest)\s+(this|it|that|isko|ise|usko)\b/,
  /\b(hack|hunt|pentest)\s+the\s+(program|target|site|website|app|domain)\b/,
  /\b(program|target|site|website|app|domain)\s+(ko\s+)?(hack|hunt|pentest)\s*(karo|kar de|kar do|kar)?\b/,
  /\bnon[- ]?stop\s+(hunt|hack|mode|on|chalao|karo)\b/,
  /\bkeep hunting\b|\bhunt non[- ]?stop\b/,
  // "don't stop" / "rukna mat" as the command itself (verified-program
  // context still required by resolveHuntEntry).
  /\b(don'?t|do not|never)\s+stop\b[^.]{0,30}\b(hack|hunt|pentest|hunting)\b/,
  /\b(rukna mat|band mat karo|stop mat karo|rukna nahi hai)\b[^.]{0,30}\b(hack|hunt|pentest|chalao|karo)\b/,
];

// Short go-ahead for a hunt whose program is already verified for
// this chat. Whole-message only (<= 4 words): "chalao", "shuru karo".
const GO_AHEAD = /^(chalao|chala do|shuru karo|shuru kar do|start karo|go|lets go|let's go|kar de|karo|haan chalao|yes start|start|don'?t stop|do not stop|rukna mat|band mat karo|stop mat karo|keep going|chalao bhai)[.!]?$/;

/**
 * Classify one user message. Returns { huntIntent, strong, verb,
 * negated, discussion, specialist, buttonReply, testLabel } — pure
 * text rules, no scope/balance knowledge. `verb` now means the short
 * go-ahead form only; generic verbs no longer count.
 */
export function detectHuntIntent(content) {
  const text = normalize(content);
  if (!text) {
    return {
      huntIntent: false, strong: false, verb: false, negated: false,
      discussion: false, specialist: false, buttonReply: false, testLabel: false,
    };
  }
  const negated = NEGATION.test(stripKeepGoing(text));
  const discussion = DISCUSSION.test(text)
    // A quoted phrase being talked about ("what does 'hack kar de' mean")
    || (/["']/.test(text) && /\b(mean|matlab|bolte|kehte)\b/.test(text));
  const specialist = SPECIALIST_REQUEST.test(text);
  const buttonReply = BUTTON_REPLY.test(text);
  const testLabel = TEST_LABEL.test(text) && !IMPERATIVE_TEST.test(text);
  const blocked = negated || discussion || specialist || buttonReply || testLabel;
  const strong = !blocked && STRONG.some((re) => re.test(text));
  const verb = !blocked && text.split(' ').length <= 4 && GO_AHEAD.test(text);
  return { huntIntent: strong, strong, verb, negated, discussion, specialist, buttonReply, testLabel };
}

const PROGRAM_HOSTS = ['hackerone.com', 'bugcrowd.com', 'yeswehack.com', 'intigriti.com'];
const PROGRAM_LINK_RE = new RegExp(`\\b(${PROGRAM_HOSTS.map((h) => h.replace('.', '\\.')).join('|')})/([^\\s/?#]+)`, 'g');
// Bare domains a user might name as the target. Known TLDs only, so file
// names (report.md, node.js, script.py) and version strings never read
// as a named target; URLs/IPs are matched separately below.
const BARE_DOMAIN_RE = /\b((?:[a-z0-9-]+\.)+(?:com|net|org|io|co|in|dev|app|xyz|me|info|biz|online|site|tech|ai|gov|edu|uk|de|fr|jp|au|ca|us|eu|cloud|digital|agency|world|live|pro|gg|tv|cc|mobi|name|store|shop|blog|news|media|group|company|systems|network|security|solutions|services|global|international)(?:\.[a-z]{2})?)\b(?::(\d{2,5}))?(\/[^\s]*)?/g;
const URL_RE = /\bhttps?:\/\/([^\s/?#:]+)(?::(\d{2,5}))?(\/[^\s]*)?/g;
const IP_RE = /\b(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{2,5}))?(\/[^\s]*)?/g;

/** Parse one scope asset identifier into { host, wildcard, port, path }. */
function parseAssetRef(identifier) {
  let raw = String(identifier ?? '').toLowerCase().trim();
  if (!raw) return null;
  raw = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const wildcard = raw.startsWith('*.');
  if (wildcard) raw = raw.slice(2);
  const [authority, ...rest] = raw.split('/');
  const path = rest.length ? `/${rest.join('/')}`.replace(/\/+$/, '') : '';
  const [host, port] = authority.split(':');
  const cleanHost = host.replace(/\.$/, '');
  if (!cleanHost || !cleanHost.includes('.')) return null;
  return { host: cleanHost, wildcard, port: port || null, path: path || null };
}

/**
 * Asset-exact host match for entry context (mirrors scope semantics):
 * a wildcard covers subdomains only (never the apex), a bare host covers
 * that host only (never its subdomains), a port/path asset only matches
 * a named target inside that port/path when the message names one.
 */
function assetMatchesNamed(asset, named) {
  if (!asset || !named?.host) return false;
  const hostOk = asset.wildcard
    ? named.host !== asset.host && named.host.endsWith(`.${asset.host}`)
    : named.host === asset.host;
  if (!hostOk) return false;
  if (asset.port && named.port && asset.port !== named.port) return false;
  if (asset.path && named.path && named.path !== '/'
    && !(named.path === asset.path || named.path.startsWith(`${asset.path}/`))) return false;
  return true;
}

const cleanNamedPath = (path) => (path ? path.replace(/[),.;!?]+$/, '') : null);

/** Every explicit target the message names: urls, bare domains, IPs. */
function namedTargets(text) {
  const named = [];
  const seen = new Set();
  const push = (host, port, path) => {
    const cleanHost = String(host ?? '').toLowerCase().replace(/\.$/, '');
    if (!cleanHost) return;
    const entry = { host: cleanHost, port: port || null, path: cleanNamedPath(path) };
    const key = `${entry.host}:${entry.port ?? ''}${entry.path ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    named.push(entry);
  };
  for (const m of text.matchAll(URL_RE)) push(m[1], m[2], m[3]);
  for (const m of text.matchAll(IP_RE)) push(m[1], m[2], m[3]);
  for (const m of text.matchAll(BARE_DOMAIN_RE)) push(m[1], m[2], m[3]);
  return named;
}

const slug = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Analyse the target/program a message names against THIS hunt's
 * verified scope (Cycle 18). Pure.
 *   assets: this hunt's resolved in-scope assets (resolveScope)
 *   program: this hunt's verified program { name, url, handle } | null
 *   knownPrograms: other linked programs [{ name, handle }] — naming one
 *     of those instead of this hunt's program is a foreign target too
 * Returns { matched, foreign, named, programLinks }:
 *   matched — a named target/program IS this hunt's verified scope
 *   foreign — a named target/program is NOT (different host, apex of a
 *     wildcard, wrong port/path, another program, or a program link
 *     that is not this hunt's verified program — including a fresh,
 *     not-yet-verified link). Foreign blocks default-ON even when some
 *     other scope is verified: the command is aimed elsewhere.
 * A message naming no target at all is neither: the hunt's own verified
 * context decides, exactly as before.
 */
export function analyzeTargetContext(content, { assets = [], program = null, knownPrograms = [] } = {}) {
  const text = normalize(content);
  const refs = (assets ?? []).map((a) => parseAssetRef(a?.identifier ?? a)).filter(Boolean);
  const named = namedTargets(text);
  const programLinks = [...text.matchAll(PROGRAM_LINK_RE)]
    .map((m) => ({ host: m[1], handle: m[2].replace(/[),.;!?]+$/, '') }));
  let matched = false;
  let foreign = false;

  for (const link of programLinks) {
    const programUrl = String(program?.url ?? '').toLowerCase();
    const programHandle = slug(program?.handle);
    const isThisProgram = Boolean(program)
      && (programUrl.includes(`${link.host}/${link.handle.toLowerCase()}`)
        || (programHandle && programHandle === slug(link.handle)));
    if (isThisProgram) matched = true;
    else foreign = true; // another program, or not verified yet
  }
  // Program-link hosts themselves are not named targets.
  const targets = named.filter((n) => !PROGRAM_HOSTS.includes(n.host)
    && !PROGRAM_HOSTS.some((h) => n.host.endsWith(`.${h}`)));
  for (const target of targets) {
    if (refs.some((ref) => assetMatchesNamed(ref, target))) matched = true;
    else foreign = true;
  }
  // Naming a known program by name/handle: this hunt's program matches,
  // any other linked program is foreign. Short/generic names are skipped
  // so ordinary words never read as a program name.
  // A program name inside a named host/link ("acme.com", the apex of a
  // wildcard) is the target analysis above, not a name mention.
  let nameText = text;
  for (const target of targets) nameText = nameText.split(target.host).join(' ');
  for (const link of programLinks) nameText = nameText.split(`${link.host}/${link.handle.toLowerCase()}`).join(' ');
  const words = new Set(nameText.split(/[^a-z0-9]+/).filter(Boolean));
  const nameHit = (candidate) => {
    const handle = slug(candidate?.handle);
    if (handle && handle.length >= 3 && words.has(handle)) return true;
    const name = slug(candidate?.name);
    return Boolean(name && name.length >= 5 && slug(nameText).includes(name));
  };
  if (program && nameHit(program)) matched = true;
  for (const other of knownPrograms ?? []) {
    if (!other) continue;
    if (program && slug(other.handle) && slug(other.handle) === slug(program.handle)) continue;
    if (program && slug(other.name) && slug(other.name) === slug(program.name)) continue;
    if (nameHit(other)) foreign = true;
  }
  return { matched, foreign, named: targets, programLinks };
}

/**
 * Does the message itself name a target that is already verified scope
 * for this hunt? Pure; `assets` is the resolveScope asset list and
 * `program` this hunt's verified program. A program link counts ONLY
 * when it is that verified program (Cycle 18) — an unverified link is
 * not context: "hack kar de https://hackerone.com/new" stays a normal
 * turn until verify_program has run.
 */
export function hasTargetContext(content, assets = [], program = null) {
  return analyzeTargetContext(content, { assets, program }).matched;
}

/**
 * Decide the non-stop mode for one turn.
 *   nonStop: true | false | undefined (explicit toggle vs untouched)
 *   verifiedProgram: this hunt already has a verified program/binding
 *   verifiedScope: this hunt's resolved scope has in-scope assets
 *   targetContext: the message names this hunt's verified target/program
 *   foreignTarget: the message names a DIFFERENT target/program (or an
 *     unverified program link) — blocks default-ON (Cycle 18)
 *   awaitingChoice: the message answers pending Start hunt / Not now
 *     buttons (system-generated reply, never a typed command)
 *   freeTurn: the one free message (never non-stop, gate unchanged)
 */
export function resolveHuntEntry({
  content = '', nonStop = undefined, verifiedProgram = false,
  verifiedScope = false, targetContext = false, foreignTarget = false,
  awaitingChoice = false, freeTurn = false,
} = {}) {
  const intent = detectHuntIntent(content);
  if (freeTurn) return { nonStop: false, source: 'free-gate', intent };
  if (nonStop === true) return { nonStop: true, source: 'explicit-on', intent };
  if (nonStop === false) return { nonStop: false, source: 'explicit-off', intent };
  if (awaitingChoice || intent.buttonReply) return { nonStop: false, source: 'button-reply', intent };
  if (intent.specialist) return { nonStop: false, source: 'specialist-request', intent };
  if (intent.testLabel) return { nonStop: false, source: 'test-labelled', intent };
  if (foreignTarget && (intent.strong || intent.verb)) {
    return { nonStop: false, source: 'target-mismatch', intent };
  }
  const context = Boolean(verifiedProgram || verifiedScope || targetContext);
  if (intent.strong && context) return { nonStop: true, source: 'hunt-intent', intent };
  if (intent.strong) return { nonStop: false, source: 'no-scope-context', intent };
  if (verifiedProgram && intent.verb) return { nonStop: true, source: 'verified-program', intent };
  return { nonStop: false, source: 'default-off', intent };
}

/**
 * Validate/clamp per-hunt options. Unknown keys are dropped; values are
 * clamped inside hard caps (a worker cap can never widen the pool cap,
 * a budget cap can never go below one useful slice). Pure.
 */
export function normalizeHuntOptions(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  if (src.budgetCapTokens != null && Number.isFinite(Number(src.budgetCapTokens))) {
    out.budgetCapTokens = Math.round(Math.max(
      HUNT_OPTION_CAPS.budgetCapMinTokens,
      Math.min(HUNT_OPTION_CAPS.budgetCapMaxTokens, Number(src.budgetCapTokens)),
    ));
  }
  // Cycle 19: explicit user skip of browse-first (toggle/option only;
  // a model can never set this — entry options come from the user turn).
  if (src.skipBrowseFirst === true) out.skipBrowseFirst = true;
  if (src.workerCap != null && Number.isFinite(Number(src.workerCap))) {
    out.workerCap = Math.round(Math.max(
      HUNT_OPTION_CAPS.workerCapMin,
      Math.min(HUNT_OPTION_CAPS.workerCapMax, Number(src.workerCap)),
    ));
  }
  return out;
}
