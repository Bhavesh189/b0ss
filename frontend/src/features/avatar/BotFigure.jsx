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
  const restL = [54 + p.swing, 234 + p.breath];
  const restR = [186 - p.swing, 234 + p.breath];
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

/** The voice line: a soft wave whose height follows the voice bands. */
function voicePath(v, t) {
  const n = 14;
  const x0 = 100;
  const w = 40;
  let d = '';
  for (let i = 0; i <= n; i += 1) {
    const k = i / n;
    const env = Math.sin(k * Math.PI); // 0 at the ends, 1 in the middle
    const amp = (v.low * 3.2 + v.mid * 2.4 + v.high * 1.6) * env;
    const y = 116 + Math.sin(k * 9 + t * 14) * amp + Math.sin(k * 17 - t * 9) * amp * 0.35;
    d += `${i ? 'L' : 'M'}${f1(x0 + k * w)} ${f1(y)}`;
  }
  return d;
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

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    let frame = 0;
    let visible = true;
    let last = performance.now();
    const start = last;

    const rig = { yaw: 0, pitch: 0, tilt: 0, desk: 0, key: 0, hands: { l: null, r: null } };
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
      const pose = isWorking || (o && outroT < 0.8) ? info.pose : info.computer ? 'stand' : info.pose;
      const targets = handTargets(pose, { t, breath: breath * 1.2, swing, yaw: rig.yaw, voice: v.level, typeL, typeR });
      for (const side of ['l', 'r']) {
        const goal = targets[side];
        const cur = rig.hands[side] ?? goal;
        const k = still ? 1 : 1 - Math.exp(-(typing ? 24 : 6) * dt);
        rig.hands[side] = [cur[0] + (goal[0] - cur[0]) * k, cur[1] + (goal[1] - cur[1]) * k];
      }

      // Write the frame.
      const sy = -breath * 1.4;
      const sL = [SHOULDER.l[0], SHOULDER.l[1] + sy];
      const sR = [SHOULDER.r[0], SHOULDER.r[1] + sy];
      if (P.armL) P.armL.setAttribute('d', sleevePath(sL, rig.hands.l, 'l'));
      if (P.armR) P.armR.setAttribute('d', sleevePath(sR, rig.hands.r, 'r'));
      if (P.handL) P.handL.setAttribute('transform', `translate(${f1(rig.hands.l[0])} ${f1(rig.hands.l[1])})`);
      if (P.handR) P.handR.setAttribute('transform', `translate(${f1(rig.hands.r[0])} ${f1(rig.hands.r[1])})`);
      if (P.torso) P.torso.setAttribute('transform', `translate(0 ${f1(sy * 0.6)})`);
      if (P.head) {
        P.head.setAttribute(
          'transform',
          `translate(${f1(rig.yaw * 4)} ${f1(rig.pitch * 4 + sy)}) rotate(${(rig.tilt * 6 + rig.yaw * 2).toFixed(2)} ${HEAD_PIVOT[0]} ${HEAD_PIVOT[1]})`,
        );
      }
      // The face (eyes + voice line) slides inside the hood: reads as a turn.
      if (P.face) P.face.setAttribute('transform', `translate(${f1(rig.yaw * 11)} ${f1(rig.pitch * 5)})`);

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
      if (P.voice) P.voice.setAttribute('d', voicePath(v, t));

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
  const viewBox = headOnly ? '44 10 152 152' : full ? '-70 0 380 380' : '0 4 240 240';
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
            d="M120 138 C78 138 46 152 36 188 L30 238 Q30 252 44 252 L196 252 Q210 252 210 238 L204 188 C194 152 162 138 120 138 Z"
          />
          {/* Kangaroo pocket + hem */}
          <path className="bb-pocket" d="M84 212 Q120 206 156 212 L162 246 L78 246 Z" />
          <path className="bb-fold" d="M66 170 Q72 200 70 236 M174 170 Q168 200 170 236" />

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
          <path
            className="bb-hood"
            fill={`url(#${id('hood')})`}
            d="M120 16 C68 16 50 58 50 102 C50 132 62 150 80 160 Q120 176 160 160 C178 150 190 132 190 102 C190 58 172 16 120 16 Z"
          />
          {/* Circuit lines on the hood */}
          <g className="bb-circuit">
            <path d="M92 26 L92 40 L80 52 L80 70 M100 22 L100 36 L88 48 L88 60 M140 22 L140 36 L152 48 L152 60 M148 26 L148 40 L160 52 L160 70" />
            <circle cx="80" cy="70" r="2" />
            <circle cx="88" cy="60" r="2" />
            <circle cx="152" cy="60" r="2" />
            <circle cx="160" cy="70" r="2" />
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
              <g className="bb-eyes">
                <ellipse className="bb-eye" cx="104" cy="90" rx="9.5" ry="9.5" fill={`url(#${id('eye')})`} />
                <ellipse className="bb-eye" cx="136" cy="90" rx="9.5" ry="9.5" fill={`url(#${id('eye')})`} />
              </g>
              {/* No mouth: a thin voice line that moves with speech */}
              <path ref={ref('voice')} className="bb-voice" d="M100 116 L140 116" />
            </g>
          </g>
          <path className="bb-screen-gloss" d="M92 70 Q104 60 124 60" />

          {/* Cap (finding): drops onto the hood */}
          <g className="bb-cap">
            <g transform="rotate(-8 120 30)">
              <path className="bb-cap-crown" d="M74 38 C76 6 164 6 166 38 Q120 30 74 38 Z" />
              <path className="bb-cap-brim" d="M66 40 Q120 26 178 36 Q184 44 172 46 Q120 38 70 48 Q60 46 66 40 Z" />
              <path className="bb-cap-seam" d="M120 12 L120 33" />
              <text className="bb-cap-logo" x="120" y="30" textAnchor="middle">
                0
              </text>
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
          <g ref={ref('handL')} className="bb-hand" transform="translate(54 234)">
            <ellipse rx="9" ry="8" />
          </g>
          <g ref={ref('handR')} className="bb-hand" transform="translate(186 234)">
            <ellipse rx="9" ry="8" />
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
