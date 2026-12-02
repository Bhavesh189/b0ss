/*
  avatarStore.js
  ---------------------------------------------------------------------------
  A tiny global store for "what is the assistant doing right now?".

  Any part of the app (chat stream, hunt runner, voice player) can call
  setAvatarActivity() and every mounted <Avatar /> reacts. Built on
  useSyncExternalStore, so there is no context provider to wire up.

  It also keeps two pieces of *non-React* audio state that the avatar reads
  every animation frame (never through React renders):
    - the registered audio source used for lip-sync (setAudioSource)
    - word-boundary "speech pulses" for device voices (pulseSpeech)
*/

import { useSyncExternalStore } from 'react';

/** Every state the avatar knows how to show. */
export const AVATAR_STATES = [
  'idle',
  'listening',
  'thinking',
  'searching',
  'scanning',
  'recon',
  'writing',
  'speaking',
];

/** States that summon the holographic terminal in front of the figure. */
export const WORKING_STATES = ['thinking', 'searching', 'scanning', 'recon', 'writing'];

/** Default status text for each state. */
export const DEFAULT_LABELS = {
  idle: 'Online',
  listening: 'Listening…',
  thinking: 'Thinking…',
  searching: 'Working…',
  scanning: 'Working…',
  recon: 'Working…',
  writing: 'Working…',
  speaking: 'Speaking…',
};

/** Coerce anything unknown to 'idle' so a typo never breaks the avatar. */
export function normalizeState(state) {
  return AVATAR_STATES.includes(state) ? state : 'idle';
}

/* ------------------------------------------------------------------------ */
/* Activity (React-facing)                                                  */
/* ------------------------------------------------------------------------ */

let activity = { state: 'idle', label: DEFAULT_LABELS.idle, streaming: false, action: null };
const activityListeners = new Set();

/**
 * Update what the avatar shows.
 * @param {{ state?: string, label?: string, streaming?: boolean }} next
 *   state     – one of AVATAR_STATES (unknown values fall back to 'idle')
 *   label     – optional custom status text; defaults to DEFAULT_LABELS[state]
 *   streaming – optional; true while a text reply is streaming in, which
 *               lets the mouth "talk" even without any audio
 *   action    – optional tool/step name (web_search, run_command, done, error…)
 *               that picks the avatar's per-action scene
 */
export function setAvatarActivity({ state = 'idle', label, streaming = false, action = null } = {}) {
  const safeState = normalizeState(state);
  // Free-text live title from the server ("Scanning ports on api.example.com");
  // falls back to the generic word for the state.
  const text = typeof label === 'string' ? label.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  const nextLabel = text || DEFAULT_LABELS[safeState];
  const nextAction = action ? String(action) : null;
  if (
    activity.state === safeState &&
    activity.label === nextLabel &&
    activity.action === nextAction &&
    activity.streaming === Boolean(streaming)
  ) {
    return; // nothing changed: skip a pointless re-render
  }
  activity = { state: safeState, label: nextLabel, streaming: Boolean(streaming), action: nextAction };
  activityListeners.forEach((listener) => listener());
}

function subscribeActivity(listener) {
  activityListeners.add(listener);
  return () => activityListeners.delete(listener);
}

const getActivity = () => activity;

/** Read the current activity: `{ state, label, streaming }`. */
export function useAvatarActivity() {
  return useSyncExternalStore(subscribeActivity, getActivity, getActivity);
}

/** Non-hook read, handy inside animation loops. */
export function getAvatarActivity() {
  return activity;
}

/* ------------------------------------------------------------------------ */
/* Audio source (read by useAudioLevel)                                     */
/* ------------------------------------------------------------------------ */

let audioSource = null;
const audioListeners = new Set();

/**
 * Register the voice output so the avatar can lip-sync to it.
 * Accepts an HTMLMediaElement (<audio>/<video>), a MediaStream
 * (e.g. a WebRTC voice track) or any Web Audio AudioNode. Pass null to clear.
 */
export function setAudioSource(source) {
  if (source === audioSource) return;
  audioSource = source || null;
  audioListeners.forEach((listener) => listener(audioSource));
}

export function getAudioSource() {
  return audioSource;
}

/** Subscribe to source changes (plain callback, not React). */
export function subscribeAudioSource(listener) {
  audioListeners.add(listener);
  return () => audioListeners.delete(listener);
}

/* ------------------------------------------------------------------------ */
/* Speech pulses (device voices / speechSynthesis)                          */
/* ------------------------------------------------------------------------ */

/*
  speechSynthesis gives us no audio stream to analyse, but it does fire a
  'boundary' event per word. The voice player calls pulseSpeech() on each one
  and useAudioLevel turns those pulses into a decaying mouth envelope.
*/
let lastPulse = { time: 0, strength: 0, count: 0 };

/**
 * Kick the mouth envelope once (call on each SpeechSynthesisUtterance
 * 'boundary' event). `strength` 0..1 (values above 1 are clamped).
 */
export function pulseSpeech(strength = 1) {
  const value = Math.max(0, Math.min(1, Number(strength) || 0));
  lastPulse = { time: performance.now(), strength: value, count: lastPulse.count + 1 };
}

/** Latest pulse `{ time, strength, count }` (time is performance.now()). */
export function getSpeechPulse() {
  return lastPulse;
}
