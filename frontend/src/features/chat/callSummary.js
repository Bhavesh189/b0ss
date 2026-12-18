/*
  Post-call summary lines are saved into the hunt as a plain assistant
  message ("Call summary — 2:34, …" / "कॉल सारांश — 2:34, …", see
  saveCallSummary in backend voice.js). Bhavesh wants them as a small
  chip on the side, not a big text block: the chat renders a compact
  "Call summary · 2:34" marker that expands on click.
*/

const CALL_SUMMARY_RE = /^(?:Call summary|कॉल सारांश)\s*—\s*(\d+:\d{2}(?::\d{2})?)\b/;

/**
 * { duration } when the message is a saved call summary, else null.
 * Kind-based first (message.kind === 'call_summary', set server-side);
 * the text pattern is only a fallback for summaries saved before the
 * kind marker existed.
 */
export function parseCallSummary(content, kind = null) {
  const match = CALL_SUMMARY_RE.exec(String(content ?? '').trim());
  if (kind === 'call_summary') return { duration: match?.[1] ?? '' };
  return match ? { duration: match[1] } : null;
}
