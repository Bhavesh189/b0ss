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
