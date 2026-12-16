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
 *      2. verified scope/target context — this hunt's verified
 *         program, any verified in-scope asset, or a target named in
 *         the message that matches the verified scope (or a program
 *         link being handed over with the command).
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

// Negation / explicit-off phrases beat any hunt verb in the same message.
const NEGATION = /\b(hack|hunt|pentest|test)\s+(mat|nahi|nahin|na)\b|\b(mat|nahi|nahin)\s+(hack|hunt|pentest)\b|\b(don'?t|do not|never|band karo|ruk ja|ruk jao)\b|(?<!non[- ])\bstop\b[^.]{0,30}\b(hack|hunt|pentest|non[- ]?stop)\b|\bnon[- ]?stop\s+(off|band|mat)\b|\bnormal chat\b|\bjust chat\b|\bsirf chat\b/;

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
];

// Short go-ahead for a hunt whose program is already verified for
// this chat. Whole-message only (<= 4 words): "chalao", "shuru karo".
const GO_AHEAD = /^(chalao|chala do|shuru karo|shuru kar do|start karo|go|lets go|let's go|kar de|karo|haan chalao|yes start|start)[.!]?$/;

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
  const negated = NEGATION.test(text);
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

const PROGRAM_LINK = /\b(hackerone\.com|bugcrowd\.com|yeswehack\.com|intigriti\.com)\//;

/**
 * Does the message itself name a target that is already verified
 * scope (an in-scope asset host, wildcard suffix included), or hand
 * over a program link with the command? Pure; `assets` is the
 * resolveScope asset list. An unverified random URL is NOT context:
 * "hack kar de https://evil.example" stays a normal turn until the
 * scope is verified.
 */
export function hasTargetContext(content, assets = []) {
  const text = normalize(content);
  if (!text) return false;
  if (PROGRAM_LINK.test(text)) return true;
  for (const asset of assets ?? []) {
    const host = String(asset?.identifier ?? '')
      .toLowerCase()
      .replace(/^[a-z]+:\/\//, '')
      .replace(/^\*\./, '')
      .split('/')[0]
      .split(':')[0]
      .trim();
    if (host && text.includes(host)) return true;
  }
  return false;
}

/**
 * Decide the non-stop mode for one turn.
 *   nonStop: true | false | undefined (explicit toggle vs untouched)
 *   verifiedProgram: this hunt already has a verified program
 *   verifiedScope: any verified in-scope asset exists for the user
 *   targetContext: the message names a verified target / program link
 *   awaitingChoice: the message answers pending Start hunt / Not now
 *     buttons (system-generated reply, never a typed command)
 *   freeTurn: the one free message (never non-stop, gate unchanged)
 */
export function resolveHuntEntry({
  content = '', nonStop = undefined, verifiedProgram = false,
  verifiedScope = false, targetContext = false, awaitingChoice = false,
  freeTurn = false,
} = {}) {
  const intent = detectHuntIntent(content);
  if (freeTurn) return { nonStop: false, source: 'free-gate', intent };
  if (nonStop === true) return { nonStop: true, source: 'explicit-on', intent };
  if (nonStop === false) return { nonStop: false, source: 'explicit-off', intent };
  if (awaitingChoice || intent.buttonReply) return { nonStop: false, source: 'button-reply', intent };
  if (intent.specialist) return { nonStop: false, source: 'specialist-request', intent };
  if (intent.testLabel) return { nonStop: false, source: 'test-labelled', intent };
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
  if (src.workerCap != null && Number.isFinite(Number(src.workerCap))) {
    out.workerCap = Math.round(Math.max(
      HUNT_OPTION_CAPS.workerCapMin,
      Math.min(HUNT_OPTION_CAPS.workerCapMax, Number(src.workerCap)),
    ));
  }
  return out;
}
