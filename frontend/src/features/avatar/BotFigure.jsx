/*
  BotFigure.jsx
  ---------------------------------------------------------------------------
  The B0SS avatar: Bhavesh's hooded bot. A grey hoodie with circuit lines on
  the hood, a dark face screen, two glowing eyes and no mouth: a thin
  glowing voice line on the face screen moves with the speech audio instead.
  One small inline SVG, animated from a requestAnimationFrame loop that
  writes attributes / CSS variables straight to the DOM (React never
  re-renders while it animates).

    variant 'bust'   head down to the belly, hands visible. Used everywhere
                     small: side panel, phone sheet, header DP, Settings.
    variant 'full'   the whole body, legs and boots. Only the call screen.
    (<= 64px)        the header DP crops to the head.

    IDLE        faces you, slowly looks left and right, blinks, breathes.
    WORKING     a laptop slides in front of him at a 3/4 tilt (so you can
                see the screen), headphones appear around his neck, he turns
                to it and types. The screen plays a scene per action
                (terminal, search, radar, report…) - see ScreenScene.
    POSES       hand to chin (thinking), palm up (approval), key card
                (Secure Vault / connect), head tilt (listening).
    FINDING     a report / platform draft starts = a bug was found: a cap
                drops onto his hood, a gold chain lands on his chest and a
                star-burst goes off behind him. The swag stays while he keeps
                working and a little after.
    OUTROS      done: a nod, the laptop slides away; error: head shake, red eyes.

  Reduced motion: a still pose per state (laptop / swag shown, no burst);
  only the voice line reacts.
*/

import { useEffect, useMemo, useRef, useState } from 'react';
import { OUTRO_MS, SCENES, isFindingAction, outroFor, sceneFor } from './avatarActions';
import ScreenScene from './ScreenScene';
import useAudioLevel from './useAudioLevel';
import './BotFigure.css';

/** At or below this size only the head is shown (header DP). */
const HEAD_ONLY_MAX = 64;
/** How long the cap + chain stay after the work that earned them ends. */
const SWAG_LINGER_MS = 12000;

/* --- rig (viewBox units; figure centred at x = 120) --------------------- */

const SHOULDER = { l: [62, 172], r: [178, 172] };
const HEAD_PIVOT = [120, 140];

/* Laptop: a 100 x 80 scene box mapped onto the tilted screen by an affine
   matrix (origin = top-left corner, axes along the top and left edges). */
const SCREEN = { tl: [146, 146], tr: [212, 136], bl: [150, 192] };
const SCREEN_BR = [SCREEN.tr[0] + SCREEN.bl[0] - SCREEN.tl[0], SCREEN.tr[1] + SCREEN.bl[1] - SCREEN.tl[1]];
const SCREEN_MATRIX = [
  (SCREEN.tr[0] - SCREEN.tl[0]) / 100,
  (SCREEN.tr[1] - SCREEN.tl[1]) / 100,
  (SCREEN.bl[0] - SCREEN.tl[0]) / 80,
  (SCREEN.bl[1] - SCREEN.tl[1]) / 80,
  SCREEN.tl[0],
  SCREEN.tl[1],
].join(' ');
/** Where the hands rest on the keyboard deck (in front of the screen). */
const KEYS = { l: [146, 214], r: [184, 206] };

/* Gloved hand: palm + four capsule fingers + thumb, drawn pointing down
   (+y) from the wrist and rotated to follow the forearm each frame.
   [x, length, base angle] per finger, index -> little finger. */
const FINGERS = [
  [-4.9, 8.4, 6],
  [-1.6, 9.6, 2],
  [1.7, 9.1, -2],
  [4.8, 7.4, -7],
];
/** Hands are drawn a little larger than the rig units so fingers read at small sizes. */
const HAND_SCALE = 1.42;
const FINGER_PHASE = [0, 1.7, 3.1, 4.6];

/* --- small helpers ------------------------------------------------------- */

/** Ease `cur` toward `target`, frame-rate independent. */
const follow = (cur, target, rate, dt) => cur + (target - cur) * (1 - Math.exp(-rate * dt));
/** Smooth pseudo-noise in about -1..1. */
const wobble = (t, a, b, c) => Math.sin(t * a) * 0.5 + Math.sin(t * b + 1.3) * 0.3 + Math.sin(t * c + 2.1) * 0.2;
const f1 = (n) => n.toFixed(1);

/** Hand targets per pose. `p` = live values for this frame. */
function handTargets(pose, p) {
  const keysL = [KEYS.l[0] + p.typeL[0], KEYS.l[1] + p.typeL[1]];
  const keysR = [KEYS.r[0] + p.typeR[0], KEYS.r[1] + p.typeR[1]];
  const restL = [56 + p.swing, 222 + p.breath];
  const restR = [184 - p.swing, 222 + p.breath];
  switch (pose) {
    case 'chin':
      return { l: keysL, r: [134 + p.yaw * 4, 140 + Math.sin(p.t * 1.4) * 1.5] };
    case 'scroll':
      return { l: keysL, r: [keysR[0] + 4, keysR[1] + Math.sin(p.t * 2.2) * 2.5] };
    case 'palm':
      return { l: keysL, r: [196, 176 + Math.sin(p.t * 2) * 2.5] };
    case 'card':
      return { l: restL, r: [192, 150 + Math.sin(p.t * 1.6) * 2.5] };
    case 'talk':
      return { l: restL, r: [180 + Math.sin(p.t * 1.7) * 5 + p.voice * 6, 214 - p.voice * 18 + Math.sin(p.t * 2.6) * 3] };
    case 'type':
      return { l: keysL, r: keysR };
    /* small idle gestures, so he never just stands there */
    case 'tug': // fiddles with a hoodie string
      return { l: restL, r: [136 + Math.sin(p.t * 3.1) * 1.5, 196 + Math.sin(p.t * 4.3) * 2] };
    case 'wave': // a little hello near the shoulder
      return { l: restL, r: [200 + Math.sin(p.t * 7) * 4, 150 + Math.sin(p.t * 3.5) * 2] };
    case 'shrug':
      return { l: [48, 222 + p.breath], r: [192, 222 + p.breath] };
    default:
      return { l: restL, r: restR };
  }
}

/** Sleeve: shoulder -> hand with a soft elbow bend (quadratic curve). */
function sleevePath([sx, sy], [hx, hy], side) {
  const mx = (sx + hx) / 2 + (side === 'l' ? -10 : 10);
  const my = (sy + hy) / 2 + 6;
  return `M${f1(sx)} ${f1(sy)}Q${f1(mx)} ${f1(my)} ${f1(hx)} ${f1(hy)}`;
}

/**
 * The mouth: a soft closed-mouth smile under the eyes (no teeth, no grin).
 * `smile` 0 = straight line, 1 = his normal gentle smile. While he speaks
 * the same line ripples with the voice bands, so it doubles as the voice line.
 */
function smilePath(v, t, smile) {
  const n = 14;
  const w = 26 + smile * 2;
  const x0 = 120 - w / 2;
  let d = '';
  for (let i = 0; i <= n; i += 1) {
    const k = i / n;
    const env = Math.sin(k * Math.PI); // 0 at the corners, 1 in the middle
    const curve = smile * 3.6 * env ** 1.4; // the middle sits lower = an upward smile
    const amp = (v.low * 2.6 + v.mid * 2 + v.high * 1.3) * env;
    const y = 112 + curve + Math.sin(k * 9 + t * 14) * amp + Math.sin(k * 17 - t * 9) * amp * 0.35;
    d += `${i ? 'L' : 'M'}${f1(x0 + k * w)} ${f1(y)}`;
  }
  return d;
}

/** Smile depth per scene (eased in the loop, so changes feel natural). */
function smileFor(scene, outro) {
  if (outro === 'error') return 0.12;
  if (outro === 'done') return 1.25;
  if (scene === 'speaking') return 0.8;
  if (scene === 'think' || scene === 'memory' || scene === 'approval' || scene === 'vault') return 0.55;
  if (scene === 'idle' || scene === 'listening') return 1;
  return 0.7; // focused while working
}

/* --- component ----------------------------------------------------------- */

export default function BotFigure({ px, state, action, streaming, colors, reducedMotion, variant = 'bust' }) {
  const rootRef = useRef(null);
  const parts = useRef({});
  const headOnly = px <= HEAD_ONLY_MAX;
  const full = variant === 'full' && !headOnly;

  // Scene from state + tool; outro (done / error) when work ends.
  const target = sceneFor(state, action);
  const [outro, setOutro] = useState(null);
  const lastWork = useRef(null);
  useEffect(() => {
    const working = SCENES[target]?.computer;
    if (working) {
      lastWork.current = target;
      setOutro(null);
      return undefined;
    }
    if (!lastWork.current) return undefined;
    lastWork.current = null;
    const kind = outroFor(action);
    setOutro(kind);
    const timer = setTimeout(() => setOutro(null), OUTRO_MS[kind]);
    return () => clearTimeout(timer);
  }, [target, action]);
  const scene = outro ?? target;
  const sceneInfo = SCENES[scene] ?? SCENES.idle;
  const working = Boolean(sceneInfo.computer);

  // Finding: cap + chain + star-burst. `burst` counts up to replay the burst.
  const [swag, setSwag] = useState(false);
  const [burst, setBurst] = useState(0);
  useEffect(() => {
    if (!isFindingAction(action)) return;
    setSwag(true);
    setBurst((n) => n + 1);
  }, [action]);
  useEffect(() => {
    if (!swag || working) return undefined;
    const timer = setTimeout(() => setSwag(false), SWAG_LINGER_MS);
    return () => clearTimeout(timer);
  }, [swag, working]);

  const voice = useAudioLevel({ state, streaming, enabled: true });
  const live = useRef({});
  live.current = { scene, info: sceneInfo, outro };

  const ref = (name) => (el) => {
    parts.current[name] = el;
  };
  const fingerRefs = (side) => (index) => (el) => {
    const key = `fingers${side}`;
    if (!parts.current[key]) parts.current[key] = [];
    parts.current[key][index] = el;
  };

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    let frame = 0;
    let visible = true;
    let last = performance.now();
    const start = last;

    const rig = { yaw: 0, pitch: 0, tilt: 0, desk: 0, key: 0, hands: { l: null, r: null }, smile: 1, hoodLag: 0, gaze: [0, 0], shrug: 0 };
    // Hoodie strings: a damped spring driven by head and body motion
    const strings = { x: 0, vx: 0, prevYaw: 0 };
    let gazeGoal = [0, 0];
    let nextGaze = 0.8;
    let gesture = null;
    let gestureUntil = 0;
    let nextGesture = 7 + Math.random() * 5;
    let look = { yaw: 0, pitch: 0, tilt: 0 };
    let nextLook = 0;
    let burstUntil = 0;
    let nextBurst = 0.4;
    let blinkAt = 1.6;
    let doubleBlink = false;
    let outroStart = 0;
    let outroKind = null;

    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible && !frame) frame = requestAnimationFrame(tick);
    });
    observer.observe(root);
    const css = (name, value) => root.style.setProperty(name, value);

    function tick(now) {
      frame = 0;
      if (!visible || document.hidden) return;
      const t = (now - start) / 1000;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const v = voice.current;
      const { info, outro: o, scene: sc } = live.current;
      const P = parts.current;
      const still = reducedMotion;

      if (o !== outroKind) {
        outroKind = o;
        outroStart = t;
      }
      const outroT = o ? t - outroStart : 0;
      const isWorking = info.computer && !(o && outroT > 0.8);

      // Laptop + headphones in / out.
      rig.desk = still ? (info.computer ? 1 : 0) : follow(rig.desk, isWorking ? 1 : 0, isWorking ? 4.5 : 3, dt);

      const breath = still ? 0 : Math.sin((t / 4.2) * Math.PI * 2);
      const swing = still ? 0 : wobble(t, 0.4, 0.75, 1.3) * 1.5;

      // Head: idle = slow left <-> right look with small pauses;
      // working = eyes on the laptop (right, down), with glances back.
      if (!still && t >= nextLook) {
        const r = () => Math.random() * 2 - 1;
        if (isWorking) look = Math.random() < 0.82 ? { yaw: 0.75 + r() * 0.12, pitch: 0.55 + r() * 0.1, tilt: 0.3 } : { yaw: 0.1, pitch: 0.1, tilt: 0 };
        else if (sc === 'listening') look = { yaw: r() * 0.15, pitch: 0.1, tilt: 0.8 };
        else if (sc === 'speaking') look = { yaw: r() * 0.25, pitch: r() * 0.1, tilt: r() * 0.25 };
        else look = { yaw: look.yaw > 0 ? -0.55 - Math.random() * 0.35 : 0.55 + Math.random() * 0.35, pitch: r() * 0.2, tilt: r() * 0.3 };
        // Idle sometimes settles back to centre before the next look.
        if (!isWorking && sc === 'idle' && Math.random() < 0.3) look = { yaw: 0, pitch: 0, tilt: 0 };
        nextLook = t + (isWorking ? 1.4 + Math.random() * 2 : 1.6 + Math.random() * 2.2);
      }
      let { yaw, pitch, tilt } = look;
      if (sc === 'approval' || sc === 'vault') ({ yaw, pitch, tilt } = { yaw: -0.1, pitch: 0, tilt: 0.3 });
      if (sc === 'think' || sc === 'memory') pitch -= 0.2;
      if (o === 'done') pitch += Math.sin(Math.min(outroT, 0.9) * Math.PI * 2.2) * 1.1 * Math.max(0, 1 - outroT / 1.3);
      if (o === 'error') yaw = Math.sin(outroT * 15) * 0.9 * Math.max(0, 1 - outroT / 1.3);
      const nod = sc === 'speaking' ? v.low * 0.5 + Math.sin(t * 6.5) * v.level * 0.2 : 0;
      const fast = o === 'error' ? 28 : o ? 14 : 3.2;
      rig.yaw = still ? yaw : follow(rig.yaw, yaw + wobble(t, 0.9, 1.7, 2.9) * 0.05, fast, dt);
      rig.pitch = still ? pitch : follow(rig.pitch, pitch + nod + breath * 0.05, o ? 14 : 4, dt);
      rig.tilt = still ? tilt : follow(rig.tilt, tilt + wobble(t, 0.5, 1.1, 1.9) * 0.08, 2.4, dt);

      // Typing bursts.
      if (!still && t >= nextBurst) {
        burstUntil = t + 0.9 + Math.random() * 2.2;
        nextBurst = burstUntil + 0.15 + Math.random() * 0.7;
      }
      const typing = !still && isWorking && t < burstUntil ? info.typing ?? 0 : 0;
      const tr = info.rate || 10;
      const press = (phase) => typing * Math.abs(Math.sin(t * tr + phase)) ** 3;
      const pl = press(0);
      const pr = press(1.9);
      rig.key = follow(rig.key, (pl + pr) / 2, 12, dt);
      const typeL = [Math.sin(t * 2.3) * 4 * typing, -pl * 4];
      const typeR = [Math.sin(t * 1.9 + 1) * 4 * typing, -pr * 4];

      // Hands: ease toward the pose targets.
      // Idle gestures every so often: fiddle with a string, a small wave, a shrug
      const calm = !still && !isWorking && !o && sc === 'idle';
      if (calm && t >= nextGesture) {
        gesture = ['tug', 'wave', 'shrug', 'tug'][Math.floor(Math.random() * 4)];
        gestureUntil = t + (gesture === 'shrug' ? 1.1 : 2 + Math.random() * 1.2);
        nextGesture = gestureUntil + 8 + Math.random() * 9;
      }
      if (!calm || t >= gestureUntil) gesture = null;
      rig.shrug = still ? 0 : follow(rig.shrug, gesture === 'shrug' ? 1 : 0, 6, dt);
      let pose = isWorking || (o && outroT < 0.8) ? info.pose : info.computer ? 'stand' : info.pose;
      if (gesture) pose = gesture;
      const targets = handTargets(pose, { t, breath: breath * 1.2, swing, yaw: rig.yaw, voice: v.level, typeL, typeR });
      for (const side of ['l', 'r']) {
        const goal = targets[side];
        const cur = rig.hands[side] ?? goal;
        const k = still ? 1 : 1 - Math.exp(-(typing ? 24 : 5) * dt);
        rig.hands[side] = [cur[0] + (goal[0] - cur[0]) * k, cur[1] + (goal[1] - cur[1]) * k];
      }

      // Write the frame.
      const sy = -breath * 1.4 - rig.shrug * 5;
      const sL = [SHOULDER.l[0], SHOULDER.l[1] + sy];
      const sR = [SHOULDER.r[0], SHOULDER.r[1] + sy];
      for (const [side, shoulder] of [['l', sL], ['r', sR]]) {
        const hand = rig.hands[side];
        const d = sleevePath(shoulder, hand, side);
        const S = side === 'l' ? 'L' : 'R';
        P[`arm${S}`]?.setAttribute('d', d);
        P[`armHi${S}`]?.setAttribute('d', d);
        // The hand continues the forearm (elbow control point -> wrist)
        const ex = (shoulder[0] + hand[0]) / 2 + (side === 'l' ? -10 : 10);
        const ey = (shoulder[1] + hand[1]) / 2 + 6;
        const angle = (Math.atan2(hand[1] - ey, hand[0] - ex) * 180) / Math.PI - 90;
        P[`hand${S}`]?.setAttribute('transform', `translate(${f1(hand[0])} ${f1(hand[1])}) rotate(${f1(angle)}) scale(${HAND_SCALE})`);
      }
      // Fingers: relaxed curl at rest, quick natural presses while typing
      for (const [side, phaseShift] of [['l', 0], ['r', 2.4]]) {
        const fingers = P[`fingers${side === 'l' ? 'L' : 'R'}`];
        if (!fingers) continue;
        for (let i = 0; i < fingers.length; i += 1) {
          const el = fingers[i];
          if (!el) continue;
          const press = typing ? typing * Math.max(0, Math.sin(t * tr * 1.15 + FINGER_PHASE[i] + phaseShift)) ** 4 : 0;
          const relax = still ? 0.15 : 0.15 + wobble(t + i * 0.7, 0.6, 1.1, 1.7) * 0.08;
          const curl = Math.min(1, relax + press * 0.85);
          el.setAttribute('transform', `translate(0 ${f1(press * 1.2)}) scale(1 ${(1 - curl * 0.28).toFixed(3)})`);
        }
      }
      // Body sways a touch with the breath and the head (weight shift)
      const sway = still ? 0 : wobble(t, 0.33, 0.61, 1.07) * 0.7 + rig.yaw * 0.6;
      if (P.torso) P.torso.setAttribute('transform', `translate(0 ${f1(sy * 0.6)}) rotate(${sway.toFixed(2)} 120 252)`);

      // Hood follows the head a beat late (cloth weight)
      rig.hoodLag = still ? rig.yaw : follow(rig.hoodLag, rig.yaw, 2.6, dt);
      if (P.hoodShell) P.hoodShell.setAttribute('transform', `rotate(${((rig.yaw - rig.hoodLag) * -3.5).toFixed(2)} 120 150)`);

      // Hoodie strings swing like cloth
      if (!still) {
        const drive = (rig.yaw - strings.prevYaw) / Math.max(dt, 0.001) * -0.9 + sway * 0.6;
        strings.prevYaw = rig.yaw;
        strings.vx += (-34 * strings.x - 4.2 * strings.vx + drive * 6) * dt;
        strings.x += strings.vx * dt;
        strings.x = Math.max(-6, Math.min(6, strings.x));
      }
      if (P.strings) {
        const tug = gesture === 'tug' ? rig.hands.r : null;
        const xL = 109 + strings.x;
        const xR = 131 + strings.x * 1.1 + (tug ? (tug[0] - 131) * 0.6 : 0);
        const yR = tug ? Math.min(200, tug[1] - 2) : 190;
        P.strings.setAttribute(
          'd',
          `M109 156 Q${f1(108 + strings.x * 0.4)} 174 ${f1(xL)} 190 M131 156 Q${f1(132 + strings.x * 0.5)} 174 ${f1(xR)} ${f1(yR)}`,
        );
      }
      if (P.head) {
        P.head.setAttribute(
          'transform',
          `translate(${f1(rig.yaw * 4)} ${f1(rig.pitch * 4 + sy)}) rotate(${(rig.tilt * 6 + rig.yaw * 2).toFixed(2)} ${HEAD_PIVOT[0]} ${HEAD_PIVOT[1]})`,
        );
      }
      // The face (eyes + voice line) slides inside the hood: reads as a turn.
      if (P.face) P.face.setAttribute('transform', `translate(${f1(rig.yaw * 11)} ${f1(rig.pitch * 5)})`);
      // Eye glances: quick little saccades inside the face, then a rest
      if (!still && t >= nextGaze) {
        const r = () => Math.random() * 2 - 1;
        gazeGoal = isWorking ? [1.6 + r() * 0.8, 1 + r() * 0.5] : Math.random() < 0.35 ? [0, 0] : [r() * 2.6, r() * 1.2];
        nextGaze = t + 0.6 + Math.random() * (isWorking ? 1.2 : 2.6);
      }
      rig.gaze = still ? [0, 0] : [follow(rig.gaze[0], gazeGoal[0], 20, dt), follow(rig.gaze[1], gazeGoal[1], 20, dt)];
      if (P.eyes) P.eyes.setAttribute('transform', `translate(${f1(rig.gaze[0])} ${f1(rig.gaze[1])})`);

      // Blink (sometimes a double blink).
      if (!still && t >= blinkAt) {
        doubleBlink = !doubleBlink && Math.random() < 0.25;
        blinkAt = t + (doubleBlink ? 0.28 : 2.4 + Math.random() * 3.6);
      }
      const sinceBlink = blinkAt - t;
      const lid = !still && sinceBlink < 0.13 ? Math.max(0.08, Math.abs(sinceBlink - 0.065) / 0.065) : 1;
      const eyeOpen = sc === 'listening' ? 1.08 : lid;
      css('--eye-open', eyeOpen.toFixed(3));
      css('--desk', rig.desk.toFixed(3));
      css('--key', rig.key.toFixed(3));
      css('--voice', v.level.toFixed(3));
      css('--screen-light', (0.35 + rig.key * 0.45).toFixed(3));
      css('--flicker', (0.9 + 0.1 * Math.sin(t * 7.3) * Math.sin(t * 2.1)).toFixed(3));
      rig.smile = still ? smileFor(sc, o) : follow(rig.smile, smileFor(sc, o), 3, dt);
      // A smile lifts the lower lids a little (happy eyes), never closes them
      css('--eye-smile', (Math.max(0, rig.smile - 0.6) * 0.12).toFixed(3));
      if (P.voice) P.voice.setAttribute('d', smilePath(v, t, rig.smile));

      frame = requestAnimationFrame(tick);
    }

    const onVisibility = () => {
      if (!document.hidden && visible && !frame) frame = requestAnimationFrame(tick);
    };
    document.addEventListener('visibilitychange', onVisibility);
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [voice, reducedMotion]);

  const style = useMemo(() => ({ '--avatar-glow': colors.glow }), [colors.glow]);
  // Square crops: head for the DP, head-to-belly bust, or the whole body.
  const viewBox = headOnly ? '44 10 152 152' : full ? '-70 0 380 380' : '-6 2 252 252';
  const uid = useMemo(() => `bf${Math.random().toString(36).slice(2, 8)}`, []);
  const id = (name) => `${uid}-${name}`;

  return (
    <div
      ref={rootRef}
      className={`b0ss-bot${headOnly ? ' b0ss-bot--head' : ''}${full ? ' b0ss-bot--full' : ''}`}
      style={style}
      data-scene={scene}
      data-working={working || undefined}
      data-outro={outro || undefined}
      data-swag={swag || undefined}
      data-dark={colors.isDark || undefined}
      data-reduced={reducedMotion || undefined}
      aria-hidden="true"
    >
      <svg viewBox={viewBox} width="100%" height="100%" focusable="false">
        <defs>
          <linearGradient id={id('hood')} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" className="bb-c-hood-hi" />
            <stop offset="1" className="bb-c-hood" />
          </linearGradient>
          <linearGradient id={id('body')} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" className="bb-c-body-hi" />
            <stop offset="1" className="bb-c-body" />
          </linearGradient>
          <radialGradient id={id('screen')} cx="0.5" cy="0.35" r="0.75">
            <stop offset="0" className="bb-c-screen-hi" />
            <stop offset="1" className="bb-c-screen" />
          </radialGradient>
          <radialGradient id={id('eye')} cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor="#ffffff" stopOpacity="0.95" />
            <stop offset="0.35" stopColor="var(--avatar-glow)" stopOpacity="1" />
            <stop offset="1" stopColor="var(--avatar-glow)" stopOpacity="0.9" />
          </radialGradient>
          <radialGradient id={id('halo')} cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor="var(--avatar-glow)" stopOpacity="0.55" />
            <stop offset="1" stopColor="var(--avatar-glow)" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={id('gold')} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#fff1a8" />
            <stop offset="0.45" stopColor="#f5c542" />
            <stop offset="1" stopColor="#b8860b" />
          </linearGradient>
          <clipPath id={id('face-clip')}>
            <rect x="82" y="58" width="76" height="68" rx="30" />
          </clipPath>
          <clipPath id={id('screen-clip')}>
            <rect x="0" y="0" width="100" height="80" />
          </clipPath>
        </defs>

        {/* Star-burst behind him (replays on every finding) */}
        <g key={burst} className={`bb-burst${burst ? ' bb-burst--go' : ''}`}>
          {Array.from({ length: 12 }, (_, i) => (
            <path key={i} className={i % 2 ? 'bb-ray bb-ray--gold' : 'bb-ray'} d="M120 92 L116 20 L124 20 Z" transform={`rotate(${i * 30} 120 92)`} />
          ))}
          {[
            [44, 52, 1],
            [196, 44, 0.8],
            [210, 128, 0.7],
            [30, 132, 0.9],
            [120, 6, 0.75],
            [170, 18, 0.6],
          ].map(([x, y, s], i) => (
            <path
              key={i}
              className="bb-spark"
              style={{ '--d': `${i * 70}ms` }}
              transform={`translate(${x} ${y}) scale(${s})`}
              d="M0 -9 L2.2 -2.2 L9 0 L2.2 2.2 L0 9 L-2.2 2.2 L-9 0 L-2.2 -2.2 Z"
            />
          ))}
        </g>

        {/* Floor shadow (full body only) */}
        {full && <ellipse className="bb-shadow" cx="120" cy="352" rx="70" ry="7" />}

        {/* Standing desk under the laptop (full body only) */}
        {full && (
          <g className="bb-desk">
            <path className="bb-desk-top" d="M112 222 L214 206 L240 214 L136 232 Z" />
            <path className="bb-desk-leg" d="M140 232 L142 348 M226 214 L228 340" />
          </g>
        )}

        {/* Legs + boots (full body only), under the hoodie hem */}
        {full && (
          <g className="bb-legs">
            <path d="M84 246 L80 336 L112 336 L118 262 L122 262 L128 336 L160 336 L156 246 Z" />
            <path className="bb-boots" d="M74 332 h40 v10 q0 4 -4 4 h-36 q-4 0 -3 -5 z M126 332 h40 l1 10 q0 4 -4 4 h-36 q-3 0 -2 -4 z" />
          </g>
        )}

        {/* Body: hoodie */}
        <g ref={ref('torso')} className="bb-torso">
          <path
            className="bb-body"
            fill={`url(#${id('body')})`}
            d="M120 138 C82 138 50 150 40 182 C33 203 35 224 39 240 C41 250 51 254 66 253 Q120 258 174 253 C189 254 199 250 201 240 C205 224 207 203 200 182 C190 150 158 138 120 138 Z"
          />
          {/* Kangaroo pocket + hem */}
          <path className="bb-pocket" d="M86 212 Q120 205 154 212 Q160 230 161 246 Q120 249 79 246 Q80 230 86 212 Z" />
          {/* Ribbed hem */}
          <path className="bb-hem" d="M42 242 Q120 252 198 242" />
          {/* Cel shading: shadow side + soft rim light, and cloth folds */}
          <path className="bb-cel-shadow" d="M168 148 C186 157 195 170 199 184 C205 205 203 225 199 240 C197 249 189 253 177 253 C186 218 184 178 168 148 Z" />
          <path className="bb-cel-hi" d="M66 160 C52 172 44 192 40 218" />
          <path className="bb-fold" d="M66 170 Q74 200 70 236 M174 170 Q166 200 170 236 M96 200 Q104 205 100 212 M146 198 Q138 204 142 211" />
          {/* Hoodie strings (secondary motion) */}
          <path ref={ref('strings')} className="bb-strings" d="M109 156 Q108 174 109 190 M131 156 Q132 174 131 190" />

          {/* Gold chain (finding) */}
          <g className="bb-chain">
            <path className="bb-chain-links" stroke={`url(#${id('gold')})`} d="M88 150 Q120 196 152 150" />
            <g className="bb-pendant" transform="translate(120 183)">
              <circle r="8.5" fill={`url(#${id('gold')})`} />
              <ellipse rx="3.2" ry="4.6" className="bb-pendant-zero" />
            </g>
          </g>

          {/* Headphones resting around the neck (working) */}
          <g className="bb-phones">
            <path className="bb-phones-band" d="M82 158 Q120 182 158 158" />
            <rect className="bb-phones-cup" x="70" y="146" width="16" height="22" rx="7" transform="rotate(-24 78 157)" />
            <rect className="bb-phones-cup" x="154" y="146" width="16" height="22" rx="7" transform="rotate(24 162 157)" />
            <circle className="bb-phones-led" cx="78" cy="157" r="1.8" />
            <circle className="bb-phones-led" cx="162" cy="157" r="1.8" />
          </g>
        </g>

        {/* Head: hood, face screen, eyes, voice line, cap */}
        <g ref={ref('head')} className="bb-head">
          <g ref={ref('hoodShell')} className="bb-hood-shell">
          <path
            className="bb-hood"
            fill={`url(#${id('hood')})`}
            d="M120 16 C68 16 50 58 50 102 C50 132 62 150 80 160 Q120 176 160 160 C178 150 190 132 190 102 C190 58 172 16 120 16 Z"
          />
          {/* Cel shading on the hood: shadow side, rim light, a soft crease */}
          <path className="bb-cel-shadow" d="M156 26 C178 44 190 74 190 102 C190 132 178 150 160 160 C174 138 178 118 176 98 C174 68 168 44 156 26 Z" />
          <path className="bb-cel-hi" d="M88 26 C70 38 58 62 56 92" />
          <path className="bb-fold" d="M120 18 Q116 30 118 44" />
          {/* Circuit lines on the hood */}
          <g className="bb-circuit">
            <path d="M92 26 L92 40 L80 52 L80 70 M100 22 L100 36 L88 48 L88 60 M140 22 L140 36 L152 48 L152 60 M148 26 L148 40 L160 52 L160 70" />
            <circle cx="80" cy="70" r="2" />
            <circle cx="88" cy="60" r="2" />
            <circle cx="152" cy="60" r="2" />
            <circle cx="160" cy="70" r="2" />
          </g>
          </g>
          {/* Opening of the hood: dark inside + thick rolled rim */}
          <path className="bb-hood-inside" d="M120 44 C86 44 72 66 72 96 C72 124 92 140 120 140 C148 140 168 124 168 96 C168 66 154 44 120 44 Z" />
          {/* V of the hood draping onto the chest */}
          <path className="bb-hood-v" d="M84 150 Q104 160 120 176 Q136 160 156 150" />
          <path className="bb-hood-rim" d="M120 44 C86 44 72 66 72 96 C72 124 92 140 120 140 C148 140 168 124 168 96 C168 66 154 44 120 44 Z" />

          {/* Face screen; the face content slides inside it as he turns */}
          <rect className="bb-screen" x="82" y="58" width="76" height="68" rx="30" fill={`url(#${id('screen')})`} />
          <g clipPath={`url(#${id('face-clip')})`}>
            <g ref={ref('face')} className="bb-face">
              <circle className="bb-halo" cx="104" cy="90" r="18" fill={`url(#${id('halo')})`} />
              <circle className="bb-halo" cx="136" cy="90" r="18" fill={`url(#${id('halo')})`} />
              <g ref={ref('eyes')} className="bb-eyes">
                <ellipse className="bb-eye" cx="104" cy="90" rx="9.5" ry="9.5" fill={`url(#${id('eye')})`} />
                <ellipse className="bb-eye" cx="136" cy="90" rx="9.5" ry="9.5" fill={`url(#${id('eye')})`} />
              </g>
              {/* A soft closed-mouth smile; it ripples with his voice when he speaks */}
              <path ref={ref('voice')} className="bb-voice" d="M107 112 Q120 118 133 112" />
            </g>
          </g>
          <path className="bb-screen-gloss" d="M92 70 Q104 60 124 60" />

          {/* Cap (finding): drops onto the hood */}
          <g className="bb-cap">
            <g transform="rotate(-8 120 30)">
              <path className="bb-cap-crown" d="M74 38 C76 6 164 6 166 38 Q120 30 74 38 Z" />
              <path className="bb-cap-brim" d="M66 40 Q120 26 178 36 Q184 44 172 46 Q120 38 70 48 Q60 46 66 40 Z" />
              <path className="bb-cap-seam" d="M120 12 L120 33" />
              {/* the cap's lime "0", drawn (not text) so it never shows up in copied page text */}
              <g className="bb-cap-logo" aria-hidden="true">
                <ellipse cx="120" cy="24.5" rx="4.2" ry="6" />
                <path d="M117.4 29 L122.6 20" />
              </g>
            </g>
          </g>
        </g>

        {/* Laptop keyboard deck (his hands rest on it) */}
        <g className="bb-laptop">
          <path className="bb-deck" d="M150 194 L212 184 L206 206 L128 222 Z" />
          <path className="bb-keys" d="M142 204 L204 193 M138 210 L203 198 M134 216 L200 204" />
        </g>
        {/* Sleeves + hands on top of the keyboard */}
        <g className="bb-arms">
          <path ref={ref('armL')} className="bb-arm" d="M62 172 Q48 206 54 234" />
          <path ref={ref('armR')} className="bb-arm" d="M178 172 Q192 206 186 234" />
          <path ref={ref('armHiL')} className="bb-arm-hi" d="M62 172 Q48 206 54 234" />
          <path ref={ref('armHiR')} className="bb-arm-hi" d="M178 172 Q192 206 186 234" />
          <g ref={ref('handL')} className="bb-hand" transform="translate(54 234)">
            <Hand side="l" fingerRefs={fingerRefs('L')} />
          </g>
          <g ref={ref('handR')} className="bb-hand" transform="translate(186 234)">
            <Hand side="r" fingerRefs={fingerRefs('R')} />
            {/* Key card for the Secure Vault / connect pose */}
            <g className="bb-keycard">
              <rect x="-10" y="-28" width="20" height="14" rx="2.5" />
              <circle cx="-4" cy="-21" r="2.6" />
              <path d="M-1.4 -21 h8 M4.6 -21 v2.6" />
            </g>
          </g>
        </g>
        {/* Laptop screen at a 3/4 tilt, in front of his sleeve so the work stays visible */}
        <g className="bb-laptop">
          <path
            className="bb-bezel"
            d={`M${SCREEN.tl[0] - 3} ${SCREEN.tl[1] - 3} L${SCREEN.tr[0] + 3} ${SCREEN.tr[1] - 3} L${SCREEN_BR[0] + 3} ${SCREEN_BR[1] + 2} L${SCREEN.bl[0] - 3} ${SCREEN.bl[1] + 2} Z`}
          />
          <g transform={`matrix(${SCREEN_MATRIX})`}>
            <rect className="bb-display" x="0" y="0" width="100" height="80" />
            <g clipPath={`url(#${id('screen-clip')})`}>
              <ScreenScene scene={working ? scene : 'think'} />
            </g>
            <rect className="bb-display-sheen" x="0" y="0" width="100" height="80" />
          </g>
        </g>
      </svg>
    </div>
  );
}

/**
 * A gloved anime hand, wrist at the origin, fingers pointing down (+y).
 * Each finger's inner rect is animated (curl / press) by the loop.
 */
function Hand({ side, fingerRefs }) {
  const mirror = side === 'l' ? -1 : 1;
  return (
    <g className="bb-hand-shape">
      {/* cuff of the sleeve */}
      <ellipse className="bb-cuff" cx="0" cy="-5" rx="9.5" ry="4.2" />
      {FINGERS.map(([x, len, angle], i) => (
        <g key={i} transform={`translate(${x * mirror} 3) rotate(${angle * mirror})`}>
          <rect ref={fingerRefs(i)} className="bb-finger" x="-1.75" y="0" width="3.5" height={len} rx="1.75" />
        </g>
      ))}
      {/* palm with the knuckle line */}
      <path className="bb-palm" d="M-7.6 -3.5 C-8.4 2 -7.2 6 -4.6 6.6 L4.6 6.6 C7.2 6 8.4 2 7.6 -3.5 C5 -6 -5 -6 -7.6 -3.5 Z" />
      <path className="bb-knuckles" d="M-5.8 4.2 Q-4.9 5.6 -3.2 4.4 Q-1.6 5.9 0 4.6 Q1.6 5.9 3.2 4.5 Q4.8 5.5 5.8 4.2" />
      <path className="bb-palm-hi" d="M-5.4 -2.8 Q-3 -4.6 1 -4.4" />
      {/* cel shadow on the outer edge of the palm */}
      <path className="bb-palm-shade" transform={`scale(${mirror} 1)`} d="M4.4 -4.4 C7 -3.6 7.9 0.5 7.1 3.6 C6.6 5.6 5.6 6.4 4.4 6.6 C5.6 3.6 5.6 -0.6 4.4 -4.4 Z" />
      {/* thumb, on the inner side */}
      <path className="bb-thumb" transform={`scale(${-mirror} 1)`} d="M6.6 -1.8 C10.6 -0.4 11.6 4 9.6 6.4 C8.6 7.4 7.2 6.8 7.4 5.4 C7.8 3.2 6.8 1.6 5.2 0.8 Z" />
    </g>
  );
}
