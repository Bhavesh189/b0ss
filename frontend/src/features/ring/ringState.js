/*
  Incoming-call state, as pure functions (tested in test/ringState.test.mjs).

  Every open tab of the user gets the same live events:
    call_ringing     { call }        -> show the incoming-call screen
    call_ring_ended  { id, status }  -> answered / declined / missed somewhere: stop
  Rings also expire locally at `expiresAt` (the server then records a missed call).

  Only ONE tab plays the ringtone: the first to claim the ring in
  localStorage. All visible tabs show the screen; answering in one stops all.
*/
export const RING_CLAIM_KEY = 'b0ss.ring.sound';

const alive = (ring, now) => ring && (!ring.expiresAt || Date.parse(ring.expiresAt) > now);

/** Next list of ringing calls after one live event (or a fresh GET /rings). */
export function nextRings(rings, event, now = Date.now()) {
  const current = (rings ?? []).filter((ring) => alive(ring, now));
  if (!event) return current;
  if (event.type === 'rings' ) return (event.items ?? []).filter((ring) => ring.status === 'ringing' && alive(ring, now));
  if (event.type === 'call_ringing') {
    const call = event.data?.call;
    if (!call?.id || !alive(call, now) || current.some((ring) => ring.id === call.id)) return current;
    return [call, ...current];
  }
  if (event.type === 'call_ring_ended') return current.filter((ring) => ring.id !== event.data?.id);
  return current;
}

/** The call to show (newest). */
export const activeRing = (rings, now = Date.now()) => (rings ?? []).find((ring) => alive(ring, now)) ?? null;

/** Seconds left before it counts as missed (for the screen). */
export function ringSecondsLeft(ring, now = Date.now()) {
  if (!ring?.expiresAt) return null;
  return Math.max(0, Math.ceil((Date.parse(ring.expiresAt) - now) / 1000));
}

/**
 * True when THIS tab should play the ringtone for this ring. The first tab
 * to claim it wins; a stale claim (a tab that closed) is taken over.
 */
export function claimRingtone(ringId, tabId, storage = globalThis.localStorage, now = Date.now()) {
  try {
    const raw = storage?.getItem(RING_CLAIM_KEY);
    const claim = raw ? JSON.parse(raw) : null;
    if (claim && claim.ringId === ringId && claim.tabId !== tabId && now - claim.at < 4000) return false;
    storage?.setItem(RING_CLAIM_KEY, JSON.stringify({ ringId, tabId, at: now }));
    return true;
  } catch {
    return true; // no storage: ring here
  }
}
