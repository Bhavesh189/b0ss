/**
 * Turn-taking helpers for voice calls (pure, unit-tested).
 *
 * Two problems they solve:
 *  1. B0SS must never answer its own voice. Browsers cancel most echo, but a
 *     speaker next to a laptop mic still leaks: the recogniser then "hears"
 *     B0SS's own sentence. isLikelyEcho() spots a transcript that is just a
 *     piece of what B0SS said (or is saying) a moment ago.
 *  2. Knowing when B0SS has finished talking. Clients that report playback
 *     tell us exactly; for the others estimateSpeechMs() gives a safe guess.
 */

/** Lower-case words, punctuation and extra spaces removed (any script). */
export function normalizeSpeech(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Rough speaking time for a line: ~14 characters a second, 1.2 s minimum, 45 s cap. */
export function estimateSpeechMs(text) {
  const chars = String(text ?? '').length;
  return Math.min(45000, Math.max(1200, Math.round((chars / 14) * 1000)));
}

/** How long after B0SS stops talking a matching transcript still counts as echo. */
export const ECHO_TAIL_MS = 2000;

/**
 * True when `heard` is most likely B0SS's own voice coming back through the mic.
 * @param {string} heard what the recogniser produced
 * @param {{ text: string, startedAt: number, endsAt: number }[]} spoken lines B0SS said recently
 * @param {number} now ms timestamp of the transcript
 */
export function isLikelyEcho(heard, spoken, now = Date.now()) {
  const said = normalizeSpeech(heard);
  if (!said) return false;
  const words = said.split(' ');
  for (const line of spoken ?? []) {
    if (!line?.text) continue;
    if (now < (line.startedAt ?? 0) - 250 || now > (line.endsAt ?? 0) + ECHO_TAIL_MS) continue;
    const ref = normalizeSpeech(line.text);
    if (!ref) continue;
    // Short bits ("haan", "okay bye") count only as an exact piece of the line
    if (words.length <= 2) {
      if (` ${ref} `.includes(` ${said} `)) return true;
      continue;
    }
    const refWords = new Set(ref.split(' '));
    const hits = words.filter((w) => refWords.has(w)).length;
    if (hits / words.length >= 0.7) return true;
  }
  return false;
}

/** How close together two copies of one utterance arrive (two listeners, a resend). */
export const DUPLICATE_WINDOW_MS = 4000;

const scriptOf = (text) => {
  const s = String(text ?? '');
  if (/[\u0600-\u06FF]/.test(s)) return 'arabic';
  if (/[\u0900-\u097F]/.test(s)) return 'devanagari';
  if (/[A-Za-z]/.test(s)) return 'latin';
  return 'other';
};

/**
 * True when `next` is the same spoken turn as `previous` arriving a second
 * time: the same utterance id, or within a few seconds the same words, one
 * containing the other, or the same length of speech written in another
 * script (Devanagari + Urdu copies of one sentence). A real follow-up
 * ("aur ek baat") within the window is different words in the same script,
 * so it still goes through.
 * @param {{ text: string, at: number, uid?: string|null }|null} previous
 * @param {{ text: string, at: number, uid?: string|null }} next
 */
const CROSS_SCRIPT_WINDOW_MS = 1500;

export function isDuplicateTurn(previous, next) {
  if (!previous || !next) return false;
  if (previous.uid && next.uid && previous.uid === next.uid) return true;
  if (next.at - previous.at > DUPLICATE_WINDOW_MS) return false;
  const a = normalizeSpeech(previous.text);
  const b = normalizeSpeech(next.text);
  if (!a || !b) return false;
  // A legit repeat ("haan" again, the same question restated) is only a
  // duplicate while the previous turn is still unanswered; once B0SS has
  // answered it, saying the same words again is a new turn.
  if (a === b) return !previous.answered;
  if (!previous.answered && a.length >= 6 && b.length >= 6 && (a.includes(b) || b.includes(a))) return true;
  const sa = scriptOf(previous.text);
  const sb = scriptOf(next.text);
  // Same words in another script (two recognisers on one utterance) arrive
  // together; a real reply in a new language comes later and must go through.
  if (previous.answered || next.at - previous.at > CROSS_SCRIPT_WINDOW_MS) return false;
  if (sa !== sb && sa !== 'other' && sb !== 'other') {
    const wa = a.split(' ').length;
    const wb = b.split(' ').length;
    return Math.abs(wa - wb) <= Math.max(1, Math.round(Math.max(wa, wb) * 0.4));
  }
  return false;
}

/**
 * Per-turn call timing (accepted design, Bhavesh 2026-12-18: "har turn
 * measure hoga"). Marks are ms timestamps; summary() returns each stage's
 * offset from the endpoint (the user stopped talking / the turn frame
 * arrived), so the log proves where the wait went — endpoint, STT, LLM
 * first clause, TTS first byte, first audio sent — instead of guessing.
 * No text content ever rides in a timing summary.
 */
export const TURN_TIMING_STAGES = ['endpoint', 'sttDone', 'llmStart', 'llmFirstClause', 'ttsFirstByte', 'firstAudioSent', 'bargeIn'];

export function createTurnTiming(now = () => Date.now()) {
  const marks = {};
  return {
    mark(stage, at = now()) {
      if (TURN_TIMING_STAGES.includes(stage) && marks[stage] === undefined) marks[stage] = at;
    },
    has: (stage) => marks[stage] !== undefined,
    /** { endpointMs: 0, sttMs, llmFirstClauseMs, ttsFirstByteMs, firstAudioMs, bargeInMs } — only stages reached. */
    summary() {
      const base = marks.endpoint ?? marks.llmStart ?? null;
      if (base === null) return {};
      const out = {};
      const put = (key, stage) => { if (marks[stage] !== undefined) out[key] = Math.max(0, Math.round(marks[stage] - base)); };
      put('sttMs', 'sttDone');
      put('llmStartMs', 'llmStart');
      put('llmFirstClauseMs', 'llmFirstClause');
      put('ttsFirstByteMs', 'ttsFirstByte');
      put('firstAudioMs', 'firstAudioSent');
      put('bargeInMs', 'bargeIn');
      return out;
    },
  };
}

const STRIP_WINDOW_MS = 15000;
function speechTokens(text) {
  return String(text ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((raw) => ({ raw, norm: normalizeSpeech(raw) }))
    .filter((token) => token.norm);
}

/**
 * Removes B0SS's own words from the START of a transcript (pre-roll
 * audio captured while B0SS was still speaking contains its echo tail
 * plus the user's interrupting words). Same rule as the client's
 * stripEcho: a run of >=2 words appearing in order in a recent line.
 * Returns the user's words ('' when it was all echo).
 */
export function stripEcho(heard, spoken, now = Date.now()) {
  const words = speechTokens(heard);
  if (!words.length) return '';
  let best = 0;
  for (const line of spoken ?? []) {
    if (!line?.text) continue;
    if (now < (line.startedAt ?? 0) - 250 || now > (line.endsAt ?? 0) + STRIP_WINDOW_MS) continue;
    const ref = normalizeSpeech(line.text).split(' ').filter(Boolean);
    for (let start = 0; start < ref.length; start += 1) {
      let k = 0;
      while (k < words.length && start + k < ref.length && ref[start + k] === words[k].norm) k += 1;
      if (k > best) best = k;
    }
  }
  if (best < 2) return String(heard).trim();
  return words.slice(best).map((token) => token.raw).join(' ');
}
