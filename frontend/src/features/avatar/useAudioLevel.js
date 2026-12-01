/*
  useAudioLevel.js
  ---------------------------------------------------------------------------
  Returns a ref that is updated every animation frame (never via React
  re-renders) with the assistant's current "voice energy":

      ref.current = { level, low, mid, high }   // all 0..1

  Where the numbers come from, in priority order:
    1. Real audio: the source registered with setAudioSource() (an
       HTMLMediaElement, a MediaStream or an AudioNode) is analysed with a
       Web Audio AnalyserNode while it is actually playing.
    2. Speech pulses: pulseSpeech() calls (speechSynthesis word boundaries)
       become a fast-attack / ~120 ms decay envelope with a little jitter.
    3. Synthetic rhythm: while state === 'speaking' (or a reply is
       streaming) and neither of the above is present, layered sines + noise
       + syllable gating fake a natural talking cadence.
    4. Otherwise the level eases back to 0.
*/

import { useEffect, useRef } from 'react';
import { getAudioSource, getSpeechPulse, subscribeAudioSource } from './avatarStore';

/* ------------------------------------------------------------------------ */
/* Shared Web Audio plumbing (one AudioContext for the whole app)           */
/* ------------------------------------------------------------------------ */

let sharedContext = null;
let consumerCount = 0;
// A media element can only ever be wrapped by ONE MediaElementSourceNode,
// so we cache them. Once wrapped, its sound flows through our context, which
// is why we never close the context after an element has been attached.
const elementNodes = new WeakMap();
const streamNodes = new WeakMap();
let hasElementNode = false;

function getContext() {
  if (sharedContext && sharedContext.state !== 'closed') return sharedContext;
  const AudioCtx = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
  if (!AudioCtx) return null;
  sharedContext = new AudioCtx();
  return sharedContext;
}

function resumeQuietly(ctx) {
  if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
}

const isMediaElement = (s) => typeof HTMLMediaElement !== 'undefined' && s instanceof HTMLMediaElement;
const isMediaStream = (s) => typeof MediaStream !== 'undefined' && s instanceof MediaStream;
const isAudioNode = (s) => typeof AudioNode !== 'undefined' && s instanceof AudioNode;

/** Turn any supported source into an AudioNode we can tap. */
function nodeForSource(source) {
  if (!source) return null;
  if (isAudioNode(source)) return source; // already in the graph; reuse its context

  const ctx = getContext();
  if (!ctx) return null;

  if (isMediaElement(source)) {
    let node = elementNodes.get(source);
    if (!node) {
      node = ctx.createMediaElementSource(source);
      node.connect(ctx.destination); // keep it audible
      elementNodes.set(source, node);
      hasElementNode = true;
    }
    return node;
  }

  if (isMediaStream(source)) {
    if (!source.getAudioTracks().length) return null;
    const cached = streamNodes.get(source);
    if (cached && cached.context === ctx) return cached;
    // Not connected to the speakers on purpose: avoids echo for mic/WebRTC.
    const node = ctx.createMediaStreamSource(source);
    streamNodes.set(source, node);
    return node;
  }

  return null;
}

/** Is the registered source producing sound right now? */
function isSourceActive(source) {
  if (!source) return false;
  if (isMediaElement(source)) return !source.paused && !source.ended;
  if (isMediaStream(source)) return source.getAudioTracks().some((t) => t.readyState === 'live' && t.enabled);
  return true; // an AudioNode: assume the caller only registers it while live
}

/* ------------------------------------------------------------------------ */
/* Helpers                                                                  */
/* ------------------------------------------------------------------------ */

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Frame-rate independent easing toward a target (attack vs. release). */
function follow(current, target, dt, attack = 0.035, release = 0.11) {
  const tau = target > current ? attack : release;
  return current + (target - current) * (1 - Math.exp(-dt / tau));
}

/** Average of byte frequency bins between two frequencies, as 0..1. */
function bandAverage(bins, sampleRate, fftSize, fromHz, toHz) {
  const hzPerBin = sampleRate / fftSize;
  const start = Math.max(0, Math.floor(fromHz / hzPerBin));
  const end = Math.min(bins.length - 1, Math.ceil(toHz / hzPerBin));
  let sum = 0;
  for (let i = start; i <= end; i += 1) sum += bins[i];
  return sum / ((end - start + 1) * 255);
}

/** Fake but natural-looking speech energy at time t (seconds). */
function syntheticSpeech(t) {
  // Syllables at ~4–5 Hz, with the rate drifting so it never feels looped.
  const syllable = Math.max(0, Math.sin(2 * Math.PI * 4.4 * t + 1.6 * Math.sin(0.83 * t)));
  // Phrases: a short gap every couple of seconds, like breathing between words.
  const phrase = Math.sin(2 * Math.PI * 0.31 * t) + 0.55 * Math.sin(2 * Math.PI * 0.13 * t + 1.1);
  const phraseGate = clamp01((phrase + 0.9) * 2.2);
  const texture = 0.6 + 0.25 * Math.sin(13.1 * t) * Math.sin(7.7 * t) + 0.15 * Math.random();
  const level = clamp01(Math.pow(syllable, 0.65) * phraseGate * texture);
  return {
    level,
    low: clamp01(level * (0.75 + 0.25 * Math.sin(3.1 * t))),
    mid: clamp01(level * (0.55 + 0.45 * Math.sin(5.3 * t + 1.2))),
    high: clamp01(level * (0.3 + 0.45 * Math.random())),
  };
}

const PULSE_DECAY_S = 0.12; // envelope time constant per word pulse
const PULSE_WINDOW_MS = 700; // pulses this recent mean "device voice is talking"

/* ------------------------------------------------------------------------ */
/* The hook                                                                 */
/* ------------------------------------------------------------------------ */

/**
 * @param {{ state?: string, streaming?: boolean, enabled?: boolean }} options
 *   state     – current avatar state (synthetic rhythm runs when 'speaking')
 *   streaming – true while a text reply streams (also drives the rhythm)
 *   enabled   – set false to stop the rAF loop (e.g. avatar off-screen)
 * @returns {{ current: { level: number, low: number, mid: number, high: number } }}
 */
export default function useAudioLevel({ state = 'idle', streaming = false, enabled = true } = {}) {
  const levelRef = useRef({ level: 0, low: 0, mid: 0, high: 0 });

  // Latest props, readable from inside the animation loop without re-binding it.
  const optsRef = useRef({ state, streaming });
  optsRef.current = { state, streaming };

  // Analyser wiring: re-attached whenever the registered source changes.
  const tapRef = useRef({ analyser: null, node: null, source: null, freq: null, time: null });

  useEffect(() => {
    consumerCount += 1;

    const detach = () => {
      const tap = tapRef.current;
      if (tap.node && tap.analyser) {
        try {
          tap.node.disconnect(tap.analyser);
        } catch {
          /* already disconnected */
        }
      }
      if (tap.source && isMediaElement(tap.source)) tap.source.removeEventListener('play', tap.onPlay);
      tapRef.current = { analyser: null, node: null, source: null, freq: null, time: null };
    };

    const attach = (source) => {
      detach();
      if (!source) return;
      let node = null;
      try {
        node = nodeForSource(source);
      } catch {
        node = null; // e.g. element already wrapped by another library
      }
      if (!node) return;
      const ctx = node.context;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.6;
      node.connect(analyser);
      resumeQuietly(ctx);
      const onPlay = () => resumeQuietly(ctx);
      if (isMediaElement(source)) source.addEventListener('play', onPlay);
      tapRef.current = {
        analyser,
        node,
        source,
        onPlay,
        freq: new Uint8Array(analyser.frequencyBinCount),
        time: new Uint8Array(analyser.fftSize),
      };
    };

    attach(getAudioSource());
    const unsubscribe = subscribeAudioSource(attach);

    return () => {
      unsubscribe();
      detach();
      consumerCount -= 1;
      // Close the context when nobody needs it, unless a media element is
      // routed through it (closing would silence that element for good).
      if (consumerCount === 0 && sharedContext && !hasElementNode) {
        sharedContext.close().catch(() => {});
        sharedContext = null;
      }
    };
  }, []);

  // The per-frame loop.
  useEffect(() => {
    if (!enabled) return undefined;
    let frame = 0;
    let last = performance.now();
    let pulseEnv = 0;
    let lastPulseCount = getSpeechPulse().count;

    const tick = (now) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const out = levelRef.current;
      const { state: st, streaming: isStreaming } = optsRef.current;
      const tap = tapRef.current;
      let target = { level: 0, low: 0, mid: 0, high: 0 };

      // Speech pulses → decaying envelope.
      const pulse = getSpeechPulse();
      if (pulse.count !== lastPulseCount) {
        lastPulseCount = pulse.count;
        const kick = pulse.strength * (0.8 + 0.2 * Math.random());
        pulseEnv = Math.max(pulseEnv, kick);
      }
      pulseEnv *= Math.exp(-dt / PULSE_DECAY_S);
      const pulsesActive = now - pulse.time < PULSE_WINDOW_MS && pulse.count > 0;

      if (tap.analyser && isSourceActive(tap.source)) {
        // 1. Real audio.
        tap.analyser.getByteTimeDomainData(tap.time);
        let sum = 0;
        for (let i = 0; i < tap.time.length; i += 1) {
          const v = (tap.time[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / tap.time.length);
        tap.analyser.getByteFrequencyData(tap.freq);
        const { sampleRate } = tap.analyser.context;
        const size = tap.analyser.fftSize;
        target = {
          level: clamp01(rms * 3.2),
          low: clamp01(bandAverage(tap.freq, sampleRate, size, 80, 400) * 1.3),
          mid: clamp01(bandAverage(tap.freq, sampleRate, size, 400, 2000) * 1.6),
          high: clamp01(bandAverage(tap.freq, sampleRate, size, 2000, 6000) * 2.2),
        };
      } else if (pulsesActive || pulseEnv > 0.01) {
        // 2. Device voice word boundaries.
        const jitter = 0.85 + 0.3 * Math.random();
        const level = clamp01(pulseEnv * jitter);
        target = {
          level,
          low: clamp01(level * (0.8 + 0.2 * Math.random())),
          mid: clamp01(level * (0.5 + 0.4 * Math.random())),
          high: clamp01(level * (0.25 + 0.4 * Math.random())),
        };
      } else if (st === 'speaking' || isStreaming) {
        // 3. Nothing to listen to: fake a talking cadence.
        target = syntheticSpeech(now / 1000);
      }

      out.level = follow(out.level, target.level, dt);
      out.low = follow(out.low, target.low, dt);
      out.mid = follow(out.mid, target.mid, dt);
      out.high = follow(out.high, target.high, dt);
      frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [enabled]);

  return levelRef;
}
