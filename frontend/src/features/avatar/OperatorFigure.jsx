/*
  OperatorFigure.jsx
  ---------------------------------------------------------------------------
  The B0SS avatar: a full-body hooded operator in a tactical mask (no human
  face), drawn as one small inline SVG and animated by a skeletal rig.

    IDLE      stands relaxed, arms straight down by his sides; breathes,
              shifts his weight, looks around, the visor blinks and glints.
              No computer.
    WORKING   a laptop on a standing desk slides in on his left by itself,
              turned 3/4 so you can see the screen. He steps over, turns to
              it and types. The screen plays a scene per action (terminal,
              search results, radar, document filling up…) – see ScreenScene.
    POSES     hand to chin (thinking / recall), palm up to you (approval),
              holds up a key card (Secure Vault / connect), leans in with a
              head tilt (listening), gestures while talking (speaking, the
              grille lights with the real voice level).
    OUTROS    done: a small nod, then the laptop slides away;
              error: a head shake, red screen, then away.

  Arms use 2-bone IK toward hand targets, so typing is real finger-on-key
  motion, not a looping sprite. All per-frame values are written straight to
  SVG attributes / CSS variables: React never re-renders while animating.
  The loop sleeps off screen and in hidden tabs. Reduced motion: a still pose
  per state (laptop shown when working), only the voice-lit grille reacts.
*/

import { useEffect, useMemo, useRef, useState } from 'react';
import { OUTRO_MS, SCENES, outroFor, sceneFor } from './avatarActions';
import ScreenScene from './ScreenScene';
import useAudioLevel from './useAudioLevel';
import './OperatorFigure.css';

/** At or below this size the dock shows a head-and-shoulders crop. */
const COMPACT_MAX = 88;

/* --- skeleton (viewBox 0 0 400 400, figure centred at x = 200) ---------- */

const SHOULDER = { l: [167, 141], r: [233, 141] };
const UPPER = 70; // shoulder → elbow
const FORE = 66; // elbow → wrist
const NECK = [200, 118];
const HIP_Y = 252;
const FLOOR = 386;

/** How far the figure steps left when the laptop comes in. */
const WORK_X = -34;

/* Laptop rig, global coordinates. Screen quad is the 100×80 scene box mapped
   by an affine matrix: origin = top-left corner, axes along the top and left
   edges (gives the 3/4 tilt). */
const SCREEN = { tl: [240, 150], tr: [332, 158], bl: [234, 232] };
const SCREEN_BR = [SCREEN.tr[0] + SCREEN.bl[0] - SCREEN.tl[0], SCREEN.tr[1] + SCREEN.bl[1] - SCREEN.tl[1]];
const SCREEN_MATRIX = [
  (SCREEN.tr[0] - SCREEN.tl[0]) / 100,
  (SCREEN.tr[1] - SCREEN.tl[1]) / 100,
  (SCREEN.bl[0] - SCREEN.tl[0]) / 80,
  (SCREEN.bl[1] - SCREEN.tl[1]) / 80,
  SCREEN.tl[0],
  SCREEN.tl[1],
].join(' ');
/** Where the fingers land on the keyboard (global). */
const KEYS = { l: [228, 243], r: [262, 247] };

/* --- small helpers ------------------------------------------------------- */

/** Ease `cur` toward `target`, frame-rate independent. */
const follow = (cur, target, rate, dt) => cur + (target - cur) * (1 - Math.exp(-rate * dt));
/** Smooth pseudo-noise in about -1..1. */
const wobble = (t, a, b, c) => Math.sin(t * a) * 0.5 + Math.sin(t * b + 1.3) * 0.3 + Math.sin(t * c + 2.1) * 0.2;
const lerp = (a, b, k) => a + (b - a) * k;
const f1 = (n) => n.toFixed(1);

/**
 * 2-bone IK: elbow position for shoulder S reaching target T.
 * `bend` +1 / -1 picks which side the elbow bows to.
 */
function solveArm([sx, sy], [tx, ty], bend) {
  let dx = tx - sx;
  let dy = ty - sy;
  let dist = Math.hypot(dx, dy) || 0.001;
  const max = UPPER + FORE - 0.5;
  if (dist > max) {
    dx *= max / dist;
    dy *= max / dist;
    dist = max;
  }
  const a = (UPPER * UPPER - FORE * FORE + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(0, UPPER * UPPER - a * a));
  const ux = dx / dist;
  const uy = dy / dist;
  const ex = sx + ux * a - uy * h * bend;
  const ey = sy + uy * a + ux * h * bend;
  return { elbow: [ex, ey], wrist: [sx + dx, sy + dy] };
}

/** Hand targets (figure-local) per pose. `p` = live params for this frame. */
function poseTargets(pose, p) {
  const keysL = [KEYS.l[0] - p.figX + p.typeL[0], KEYS.l[1] + p.typeL[1]];
  const keysR = [KEYS.r[0] - p.figX + p.typeR[0], KEYS.r[1] + p.typeR[1]];
  const hangL = [158 + p.swing * 3, 268 + p.breath * 1.5];
  const hangR = [242 - p.swing * 3, 268 + p.breath * 1.5];
  switch (pose) {
    case 'chin':
      return { l: keysL, r: [212 + p.yaw * 6, 116 + p.pitch * 3] };
    case 'scroll':
      return { l: keysL, r: [keysR[0] + 6, keysR[1] + 1 + Math.sin(p.t * 2.2) * 2.5] };
    case 'palm':
      return { l: keysL, r: [262, 168 + Math.sin(p.t * 2) * 3] };
    case 'card':
      return { l: hangL, r: [252, 122 + Math.sin(p.t * 1.6) * 3] };
    case 'listen':
      return { l: hangL, r: [hangR[0] - 2, hangR[1] - 4] };
    case 'talk':
      return { l: hangL, r: [244 + Math.sin(p.t * 1.7) * 8 + p.voice * 10, 196 - p.voice * 26 + Math.sin(p.t * 2.6) * 6] };
    case 'type':
      return { l: keysL, r: keysR };
    default:
      return { l: hangL, r: hangR };
  }
}

/** Arm path: upper arm + forearm as one round-capped stroke. */
const armPath = (s, e, w) => `M${f1(s[0])} ${f1(s[1])}L${f1(e[0])} ${f1(e[1])}L${f1(w[0])} ${f1(w[1])}`;

/* --- component ----------------------------------------------------------- */

export default function OperatorFigure({ px, state, action, streaming, colors, reducedMotion }) {
  const rootRef = useRef(null);
  const parts = useRef({});
  const compact = px <= COMPACT_MAX;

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

    const rig = { figX: 0, turn: 0, desk: 0, yaw: 0, pitch: 0, tilt: 0, lean: 0, hands: { l: null, r: null }, key: 0 };
    let look = { yaw: 0, pitch: 0, tilt: 0 };
    let nextLook = 0;
    let burstUntil = 0;
    let nextBurst = 0.5;
    let blinkAt = 2;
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

      // Voice → grille (always, also with reduced motion).
      css('--voice', v.level.toFixed(3));
      css('--v-low', v.low.toFixed(3));
      css('--v-mid', v.mid.toFixed(3));
      css('--v-high', v.high.toFixed(3));

      const still = reducedMotion;
      const working = info.computer && !(o && t - outroStart > 0.75 && outroKind === o);
      if (o !== outroKind) {
        outroKind = o;
        outroStart = t;
      }
      const outroT = o ? t - outroStart : 0;

      // Step over to the laptop / back; desk slides in / away.
      rig.figX = still ? (info.computer ? WORK_X : 0) : follow(rig.figX, working && !compact ? WORK_X : 0, 3.2, dt);
      rig.desk = still ? (info.computer ? 1 : 0) : follow(rig.desk, working ? 1 : 0, working ? 4 : 3, dt);
      rig.turn = follow(rig.turn, working && !compact ? 1 : 0, 3.5, dt);

      const breath = still ? 0 : Math.sin((t / 4) * Math.PI * 2);
      const swing = still ? 0 : wobble(t, 0.45, 0.8, 1.35);

      // Head: look around while idle; eyes on the screen while working.
      if (!still && t >= nextLook) {
        const r = () => Math.random() * 2 - 1;
        if (working) look = Math.random() < 0.8 ? { yaw: 0.8 + r() * 0.15, pitch: 0.55 + r() * 0.15, tilt: 0.25 + r() * 0.2 } : { yaw: 0.2, pitch: 0, tilt: 0 };
        else if (sc === 'listening') look = { yaw: r() * 0.2, pitch: 0.15, tilt: 0.9 };
        else if (sc === 'speaking') look = { yaw: r() * 0.35, pitch: r() * 0.15, tilt: r() * 0.3 };
        else look = { yaw: r() * 0.9, pitch: r() * 0.3, tilt: r() * 0.5 };
        nextLook = t + (working ? 1.2 + Math.random() * 2 : 1.8 + Math.random() * 2.8);
      }
      let { yaw, pitch, tilt } = look;
      if (sc === 'approval' || sc === 'vault') ({ yaw, pitch, tilt } = { yaw: 0, pitch: 0, tilt: 0.25 });
      if (sc === 'think' || sc === 'memory') pitch -= 0.25;
      if (o === 'done') pitch += Math.sin(Math.min(outroT, 0.9) * Math.PI * 2.2) * 0.9 * (1 - outroT / 1.3);
      if (o === 'error') yaw = 0.3 + Math.sin(outroT * 16) * 0.8 * Math.max(0, 1 - outroT / 1.2);
      const nod = sc === 'speaking' ? v.low * 0.5 + Math.sin(t * 6.5) * v.level * 0.2 : 0;
      const rate = o === 'error' ? 30 : 4;
      rig.yaw = still ? yaw : follow(rig.yaw, yaw + wobble(t, 0.9, 1.7, 2.9) * 0.06, rate, dt);
      rig.pitch = still ? pitch : follow(rig.pitch, pitch + nod + breath * 0.05, o ? 14 : 4.5, dt);
      rig.tilt = still ? tilt : follow(rig.tilt, tilt + wobble(t, 0.5, 1.1, 1.9) * 0.08, 2.6, dt);
      rig.lean = follow(rig.lean, sc === 'listening' ? 1 : working ? 0.5 : 0, 3, dt);

      // Typing bursts: finger offsets on the keyboard.
      if (!still && t >= nextBurst) {
        burstUntil = t + 1 + Math.random() * 2.2;
        nextBurst = burstUntil + 0.15 + Math.random() * 0.7;
      }
      const typing = !still && working && t < burstUntil ? info.typing ?? 0 : 0;
      const tr = info.rate || 10;
      const press = (phase) => typing * Math.abs(Math.sin(t * tr + phase)) ** 3;
      const pl = press(0);
      const pr = press(1.9);
      rig.key = follow(rig.key, (pl + pr) / 2, 12, dt);
      const typeL = [Math.sin(t * 2.3) * 5 * typing, -pl * 6];
      const typeR = [Math.sin(t * 1.9 + 1) * 6 * typing, -pr * 6];

      // Arms: IK toward the pose targets, eased so poses blend smoothly.
      const pose = working || (o && outroT < 0.75) ? info.pose : info.computer ? 'stand' : info.pose;
      const targets = poseTargets(pose, { t, figX: rig.figX, breath, swing, yaw: rig.yaw, pitch: rig.pitch, voice: v.level, typeL, typeR });
      for (const side of ['l', 'r']) {
        const goal = targets[side];
        const cur = rig.hands[side] ?? goal;
        const k = still ? 1 : 1 - Math.exp(-(typing ? 26 : 7) * dt);
        rig.hands[side] = [lerp(cur[0], goal[0], k), lerp(cur[1], goal[1], k)];
      }

      // Body transform: step, weight shift, breathing, lean toward the screen.
      const sway = still ? 0 : swing * 1.4 + (working ? 1.5 : 0);
      const bodyTransform = `translate(${f1(rig.figX)} 0) rotate(${(sway + rig.lean * 2).toFixed(2)} 200 ${FLOOR})`;
      if (P.body) P.body.setAttribute('transform', bodyTransform);
      if (P.arms) P.arms.setAttribute('transform', bodyTransform);
      if (P.torso) P.torso.setAttribute('transform', `translate(0 ${f1(-breath * 1.6)}) scale(${(1 + breath * 0.012).toFixed(4)} 1)`);
      // Shoulders rise with the breath; the turned body squeezes a little.
      const sy = -breath * 1.6;
      const squeeze = rig.turn * 4;
      const sL = [SHOULDER.l[0] + squeeze, SHOULDER.l[1] + sy];
      const sR = [SHOULDER.r[0] - squeeze * 0.5, SHOULDER.r[1] + sy];
      const armL = solveArm(sL, rig.hands.l, 1);
      const armR = solveArm(sR, rig.hands.r, -1);
      if (P.armL) P.armL.setAttribute('d', armPath(sL, armL.elbow, armL.wrist));
      if (P.armR) P.armR.setAttribute('d', armPath(sR, armR.elbow, armR.wrist));
      if (P.handL) P.handL.setAttribute('transform', `translate(${f1(armL.wrist[0])} ${f1(armL.wrist[1])})`);
      if (P.handR) P.handR.setAttribute('transform', `translate(${f1(armR.wrist[0])} ${f1(armR.wrist[1])})`);
      // Upper-arm sleeves read better drawn behind the torso when hanging.
      if (P.head) {
        P.head.setAttribute(
          'transform',
          `translate(${f1(rig.yaw * 5 + rig.lean * 2)} ${f1(rig.pitch * 4 + sy + rig.lean * 2)}) rotate(${(rig.tilt * 9 + rig.yaw * 2).toFixed(2)} ${NECK[0]} ${NECK[1]})`,
        );
      }
      // Visor looks where the head points; blink = brief dim.
      if (!still && t >= blinkAt) blinkAt = t + 2.5 + Math.random() * 4;
      const blink = !still && blinkAt - t < 0.12 ? 0.15 : 1;
      css('--look-x', f1(rig.yaw * 7));
      css('--look-y', f1(rig.pitch * 3));
      css('--blink', blink.toFixed(2));
      css('--glint', ((t * 0.35) % 1.6).toFixed(3));
      css('--hood-sway', (swing * 1.6 + rig.yaw * 2.2).toFixed(2));
      css('--desk', rig.desk.toFixed(3));
      css('--key', rig.key.toFixed(3));
      css('--screen-light', (0.35 + rig.key * 0.4).toFixed(3));
      css('--flicker', (0.88 + 0.12 * Math.sin(t * 7.3) * Math.sin(t * 2.1)).toFixed(3));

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
  }, [voice, reducedMotion, compact]);

  const style = useMemo(() => ({ '--avatar-glow': colors.glow }), [colors.glow]);
  // Dock: head and shoulders only; the screen light on the visor shows work.
  const viewBox = compact ? '128 22 144 144' : '0 0 400 400';

  return (
    <div
      ref={rootRef}
      className={`b0ss-op${compact ? ' b0ss-op--compact' : ''}`}
      style={style}
      data-scene={scene}
      data-working={sceneInfo.computer || undefined}
      data-dark={colors.isDark || undefined}
      data-reduced={reducedMotion || undefined}
      aria-hidden="true"
    >
      <svg viewBox={viewBox} width="100%" height="100%" focusable="false">
        <defs>
          {/* Screen light on the hoodie stays inside the hoodie's outline */}
          <clipPath id="op-jacket-clip">
            <path d={`M162 140 Q200 124 238 140 L246 200 L234 ${HIP_Y + 6} L166 ${HIP_Y + 6} L154 200 Z`} />
          </clipPath>
          <linearGradient id="op-jacket" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" className="op-c-jacket-hi" />
            <stop offset="1" className="op-c-jacket" />
          </linearGradient>
          <linearGradient id="op-visor" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="var(--avatar-glow)" stopOpacity="0.55" />
            <stop offset="0.5" stopColor="var(--avatar-glow)" stopOpacity="1" />
            <stop offset="1" stopColor="var(--avatar-glow)" stopOpacity="0.55" />
          </linearGradient>
          <radialGradient id="op-screen-glow" cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor="var(--avatar-glow)" stopOpacity="0.4" />
            <stop offset="1" stopColor="var(--avatar-glow)" stopOpacity="0" />
          </radialGradient>
          <clipPath id="op-screen-clip">
            <rect x="0" y="0" width="100" height="80" />
          </clipPath>
        </defs>

        {/* Floor shadow */}
        <ellipse className="op-shadow" cx="200" cy={FLOOR + 2} rx="62" ry="7" />

        {/* Standing desk (behind the figure's reach) */}
        <g className="op-desk">
          {/* Screen light spills on the wall behind him (drawn behind the figure) */}
          <ellipse className="op-screen-glow" cx="290" cy="190" rx="96" ry="74" fill="url(#op-screen-glow)" />
          <path className="op-desk-leg" d="M214 252 L210 384 M330 262 L334 384 M352 242 L356 372" />
          <path className="op-desk-top" d="M196 250 L336 262 L364 242 L228 232 Z" />
          <path className="op-desk-edge" d="M196 250 L336 262 L336 268 L196 256 Z" />
        </g>

        {/* The operator */}
        <g ref={ref('body')} className="op-body">
          {/* Legs */}
          <path className="op-legs" d={`M178 ${HIP_Y} L174 ${FLOOR - 8} L194 ${FLOOR - 8} L199 ${HIP_Y + 24} L201 ${HIP_Y + 24} L206 ${FLOOR - 8} L226 ${FLOOR - 8} L222 ${HIP_Y} Z`} />
          <path className="op-boots" d={`M170 ${FLOOR - 10} h26 v8 q0 3 -3 3 h-24 q-3 0 -2 -4 z M204 ${FLOOR - 10} h26 l2 8 q0 3 -3 3 h-24 q-2 0 -1 -3 z`} />

          {/* Torso: hoodie */}
          <g ref={ref('torso')} className="op-torso">
            <path className="op-jacket" d={`M162 140 Q200 124 238 140 L246 200 L234 ${HIP_Y + 6} L166 ${HIP_Y + 6} L154 200 Z`} />
            <path className="op-seam" d={`M200 132 L200 ${HIP_Y + 4}`} />
            <path className="op-pocket" d="M176 214 L224 214 L228 240 L172 240 Z" />
            <path className="op-cord" d="M193 134 L191 168 M207 134 L209 168" />
            <ellipse className="op-light" cx="250" cy="196" rx="40" ry="64" fill="url(#op-screen-glow)" clipPath="url(#op-jacket-clip)" />
          </g>

          {/* Head: hood + mask + visor + grille */}
          <g ref={ref('head')} className="op-head">
            <g className="op-hood-back">
              <path className="op-hood" d="M200 30 Q146 34 148 96 Q150 128 164 142 L236 142 Q250 128 252 96 Q254 34 200 30 Z" />
            </g>
            <path className="op-face-shadow" d="M200 50 Q166 52 168 92 Q170 118 200 122 Q230 118 232 92 Q234 52 200 50 Z" />
            <g className="op-mask">
              <path className="op-mask-shell" d="M200 58 Q176 60 176 88 Q178 112 200 116 Q222 112 224 88 Q224 60 200 58 Z" />
              <g className="op-visor-wrap">
                <rect className="op-visor" x="178" y="74" width="44" height="12" rx="6" fill="url(#op-visor)" />
                <rect className="op-visor-glint" x="178" y="74" width="8" height="12" rx="3" />
              </g>
              <g className="op-grille">
                <rect className="op-band op-band--low" x="190" y="98" width="20" height="2.6" rx="1.3" />
                <rect className="op-band op-band--mid" x="192" y="103" width="16" height="2.4" rx="1.2" />
                <rect className="op-band op-band--high" x="194" y="107.5" width="12" height="2.2" rx="1.1" />
              </g>
            </g>
            <path className="op-hood-rim" d="M200 36 Q152 40 154 96 Q156 124 168 138 M200 36 Q248 40 246 96 Q244 124 232 138" />
          </g>

        </g>

        {/* Laptop on the desk, between his body and his hands */}
        <g className="op-laptop">
          <path className="op-base" d="M206 248 L300 256 L326 240 L234 233 Z" />
          <path className="op-keys" d="M220 244 L296 251 M226 240 L304 247 M232 237 L310 243" />
          <path className="op-bezel" d={`M${SCREEN.tl[0] - 4} ${SCREEN.tl[1] - 4} L${SCREEN.tr[0] + 4} ${SCREEN.tr[1] - 4} L${SCREEN_BR[0] + 4} ${SCREEN_BR[1] + 3} L${SCREEN.bl[0] - 4} ${SCREEN.bl[1] + 3} Z`} />
          <g transform={`matrix(${SCREEN_MATRIX})`}>
            <rect className="op-display" x="0" y="0" width="100" height="80" />
            <g clipPath="url(#op-screen-clip)">
              <ScreenScene scene={sceneInfo.computer ? scene : 'think'} />
            </g>
            <rect className="op-display-sheen" x="0" y="0" width="100" height="80" />
          </g>
        </g>
        {/* Arms + hands on top of the keyboard; same transform as the body */}
        <g ref={ref('arms')} className="op-arms">
            {/* Arms (IK-driven; paths are set every frame) */}
            <path ref={ref('armL')} className="op-arm" d="M167 141L160 205L158 268" />
            <path ref={ref('armR')} className="op-arm" d="M233 141L240 205L242 268" />
            <g ref={ref('handL')} className="op-hand" transform="translate(158 268)">
              <circle r="8.5" />
            </g>
            <g ref={ref('handR')} className="op-hand" transform="translate(242 268)">
              <circle r="8.5" />
              {/* Key card for the Secure Vault pose */}
              <g className="op-keycard">
                <rect x="-11" y="-30" width="22" height="15" rx="2.5" />
                <circle cx="-4" cy="-22.5" r="3" />
                <path d="M-1 -22.5 h9 M5 -22.5 v3" />
              </g>
            </g>
        </g>
      </svg>
    </div>
  );
}
