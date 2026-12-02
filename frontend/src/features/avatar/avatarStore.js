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
  idle: 'Ready',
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
  recordStep(safeState, text, nextAction);
}

/* ------------------------------------------------------------------------ */
/* Step log: what B0SS has done in the current hunt (newest first)          */
/* ------------------------------------------------------------------------ */

const MAX_STEPS = 5;
let steps = [];
let stepsChat = null; // which hunt the log belongs to // [{ id, text, status: 'active' | 'done' | 'error' }]
let stepSeq = 0;
const stepListeners = new Set();

function emitSteps() {
  stepListeners.forEach((listener) => listener());
}

function pushStep(text, status = 'active') {
  // Only the newest step is "active"; earlier ones are finished
  const settled = steps.map((step) => (step.status === 'active' ? { ...step, status: 'done' } : step));
  steps = [{ id: ++stepSeq, text, status }, ...settled].slice(0, MAX_STEPS);
  emitSteps();
}

// Real, server-sent step titles become log lines. Generic fallbacks
// ("Working…") and reply streaming are not steps.
function recordStep(state, text, action) {
  if (!text || !WORKING_STATES.includes(state) || action === 'reply') return;
  if (steps[0]?.text === text) return;
  if (steps.length === 0) return; // no run started (e.g. replaying a voice state)
  pushStep(text);
}

/** A new message was sent: start a fresh log for this run. */
export function startAvatarRun(firstStep = 'Started hunt', chatId = null) {
  stepsChat = chatId;
  steps = [];
  pushStep(firstStep);
}

/** The run ended: settle the newest step as done or failed. */
export function finishAvatarRun(failed = false) {
  if (steps.length === 0) return;
  steps = steps.map((step, index) => (index === 0 ? { ...step, status: failed ? 'error' : 'done' } : step));
  if (failed) pushStep('Stopped with an error', 'error');
  else emitSteps();
}

/** Leaving the hunt (new hunt / other chat): clear the log. */
export function resetAvatarSteps(keepForChatId) {
  // Opening the same hunt again (or a re-mount) keeps its log
  if (keepForChatId && keepForChatId === stepsChat) return;
  stepsChat = keepForChatId ?? null;
  if (steps.length === 0) return;
  steps = [];
  emitSteps();
}

function subscribeSteps(listener) {
  stepListeners.add(listener);
  return () => stepListeners.delete(listener);
}

const getSteps = () => steps;

/** Read the step log (newest first, at most five). */
export function useAvatarSteps() {
  return useSyncExternalStore(subscribeSteps, getSteps, getSteps);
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
