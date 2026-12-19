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
import { emptySteps, reduceSteps, settleSteps, stepsFromServer } from './huntSteps';
import { capText } from '../../utils/format.js';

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
export const DEFAULT_LABELS = Object.assign(Object.create(null), {
  idle: 'Free right now',
  listening: 'Listening…',
  thinking: 'Thinking…',
  searching: 'Hunting…',
  scanning: 'Hunting…',
  recon: 'Hunting…',
  writing: 'Working…',
  speaking: 'Speaking…',
});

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
  const text = typeof label === 'string' ? capText(label.replace(/\s+/g, ' ').trim(), 120) : '';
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

/* ------------------------------------------------------------------------ */
/* Step log: the hunt's steps, oldest first (see huntSteps.js)              */
/* ------------------------------------------------------------------------ */

let stepModel = emptySteps();
const stepListeners = new Set();

function setStepModel(next) {
  if (next === stepModel) return;
  stepModel = next;
  stepListeners.forEach((listener) => listener());
}

/** Opening a hunt: show its saved steps (server rebuilds them from the log). */
export function loadHuntSteps(chatId, saved, lastSeq = 0) {
  const next = stepsFromServer(chatId, saved, lastSeq);
  // Live steps that arrived while the request was in flight stay on the end
  const newer = stepModel.chatId === chatId ? stepModel.items.filter((s) => s.seq > next.seq) : [];
  if (newer.length) {
    const top = stepModel;
    setStepModel({ ...next, items: [...next.items, ...newer], seq: top.seq, turn: top.turn, turnEnded: top.turnEnded, wroteReply: top.wroteReply });
    return;
  }
  setStepModel(next);
}

/** One live hunt event (status / user_message / delta / done / error). */
export function applyHuntEvent(chatId, event) {
  if (!chatId || stepModel.chatId !== chatId) return;
  setStepModel(reduceSteps(stepModel, event));
}

/** A new message was sent from this tab: steps for it follow live. */
export function startAvatarRun(chatId = null) {
  if (chatId && stepModel.chatId !== chatId) setStepModel(emptySteps(chatId));
}

/** The stream ended: settle a step still shown as running. */
export function finishAvatarRun(failed = false) {
  setStepModel(settleSteps(stepModel, failed));
}

/** Another hunt (or New Hunt): its own, empty list until loaded. */
export function resetAvatarSteps(keepForChatId) {
  if (keepForChatId && keepForChatId === stepModel.chatId) return;
  setStepModel(emptySteps(keepForChatId ?? null));
}

function subscribeSteps(listener) {
  stepListeners.add(listener);
  return () => stepListeners.delete(listener);
}

const getSteps = () => stepModel.items;

/** Read the step list (oldest first). */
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
