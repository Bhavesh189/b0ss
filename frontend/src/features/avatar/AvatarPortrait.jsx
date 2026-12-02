/*
  AvatarPortrait.jsx
  ---------------------------------------------------------------------------
  The B0SS avatar: a hooded operator in a tactical mask, typing at a laptop.
  It is a cut-out puppet, not one flat photo. Separate image layers move on
  their own, driven every frame by a small motion "rig":

    plate     – shoulders, chest, keyboard (breathes: rise + swell)
    hood      – pivots at the shoulders, follows the head, cloth sways
    head      – mask + visor + grille: looks around, tilts, nods, glances
                down at the screen while working, nods along when speaking
    hands     – left / right gloves type in bursts (fast while working,
                the odd burst while idle, still while listening)
    visor     – reflections that change: a scrolling terminal mirrored in
                the lenses, a glint that slides as the head turns
    grille    – lit from inside by the real voice level (TTS AnalyserNode)
    ambience  – keyboard light that flickers with the typing, rim, motes

  Per-frame values are CSS custom properties on the root, so React never
  re-renders during animation. The loop sleeps off screen / in hidden tabs.
  Reduced motion: layers stay still; only the voice-lit grille reacts.
*/

import { useEffect, useMemo, useRef } from 'react';
import plateUrl from './assets/operator-plate.webp';
import hoodUrl from './assets/operator-hood.webp';
import headUrl from './assets/operator-face.webp';
import handLeftUrl from './assets/operator-hand-l.webp';
import handRightUrl from './assets/operator-hand-r.webp';
import posterUrl from './assets/operator-poster.webp';
import faceUrl from './assets/b0ss-face.webp';
import { WORKING_STATES } from './avatarStore';
import { createTerminalPainter } from './terminalCanvas';
import useAudioLevel from './useAudioLevel';
import { hueShiftFor } from './useThemeColors';
import './AvatarPortrait.css';

/** Below this size only the face crop is shown (dock, small chips). */
const COMPACT_MAX = 88;

/** Hue of the source image's green rim light (measured). */
const PHOTO_HUE = 125;

const TERMINAL_TEXT = '#d4dae2';

/** Dust motes; fixed positions so the layout never jumps. */
const MOTES = [
  [12, 64, 0], [20, 28, 2.4], [82, 20, 1.2], [88, 58, 3.6],
  [70, 40, 0.8], [28, 46, 4.4], [52, 8, 2], [6, 40, 5.2],
];

/* --- small motion helpers ------------------------------------------------ */

/** Eases `cur` toward `target`, frame-rate independent. */
const follow = (cur, target, rate, dt) => cur + (target - cur) * (1 - Math.exp(-rate * dt));

/** Smooth pseudo-noise in about -1..1 (sum of incommensurate sines). */
const wobble = (t, a, b, c) => Math.sin(t * a) * 0.5 + Math.sin(t * b + 1.3) * 0.3 + Math.sin(t * c + 2.1) * 0.2;

/** How each state moves: how much it looks around, how much it types… */
const MOODS = {
  idle: { look: 1, typing: 0.55, typeRate: 9, pitch: 0 },
  listening: { look: 0.35, typing: 0, typeRate: 0, pitch: -0.25 },
  speaking: { look: 0.45, typing: 0, typeRate: 0, pitch: -0.1 },
  thinking: { look: 0.7, typing: 0.5, typeRate: 7, pitch: -0.35 },
  working: { look: 0.3, typing: 1, typeRate: 16, pitch: 0.75 },
};

export default function AvatarPortrait({ px, state, streaming, colors, reducedMotion }) {
  const rootRef = useRef(null);
  const canvasRef = useRef(null);
  const compact = px <= COMPACT_MAX;
  const working = WORKING_STATES.includes(state);

  const voice = useAudioLevel({ state, streaming, enabled: true });

  const live = useRef({ state, working, glow: colors.glow });
  live.current = { state, working, glow: colors.glow };

  const style = useMemo(() => {
    const { deg, saturation } = hueShiftFor(colors.glow, PHOTO_HUE);
    return { '--hue-shift': `${deg}deg`, '--rim-sat': saturation, '--avatar-glow': colors.glow };
  }, [colors.glow]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;

    let frame = 0;
    let visible = true;
    let last = performance.now();
    const start = last;
    let painter = null;
    let painterCanvas = null;
    let paintedAt = -1;

    // Rig state, eased each frame.
    const rig = { yaw: 0, pitch: 0, tilt: 0, left: 0, right: 0, key: 0 };
    let lookTarget = { yaw: 0, pitch: 0, tilt: 0 };
    let nextLookAt = 0;
    let burstUntil = 0;
    let nextBurstAt = 0.8;

    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible && !frame) frame = requestAnimationFrame(tick);
    });
    observer.observe(root);

    const set = (name, value) => root.style.setProperty(name, value);

    function tick(now) {
      frame = 0;
      if (!visible || document.hidden) return; // resumes on intersection / visibility
      const t = (now - start) / 1000;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const v = voice.current;
      const { state: s, working: isWorking } = live.current;

      // Voice → grille light (also with reduced motion).
      set('--voice', v.level.toFixed(3));
      set('--v-low', v.low.toFixed(3));
      set('--v-mid', v.mid.toFixed(3));
      set('--v-high', v.high.toFixed(3));

      if (!reducedMotion && !compact) {
        const mood = isWorking ? MOODS.working : MOODS[s] ?? MOODS.idle;

        // Breathing: ~4.2 s cycle, clearly visible.
        const breath = Math.sin((t / 4.2) * Math.PI * 2);
        set('--breath', breath.toFixed(3));

        // Look around: a new gaze every 1.6–4.5 s, scaled by mood.
        if (t >= nextLookAt) {
          const r = () => Math.random() * 2 - 1;
          lookTarget = { yaw: r() * mood.look, pitch: mood.pitch + r() * 0.3 * mood.look, tilt: r() * 0.7 * mood.look };
          // While working: mostly eyes on the screen, the odd glance up.
          if (isWorking && Math.random() < 0.7) lookTarget = { yaw: r() * 0.25, pitch: mood.pitch, tilt: r() * 0.25 };
          nextLookAt = t + 1.6 + Math.random() * 2.9;
        }
        // Speaking: small nods that follow the voice.
        const nod = s === 'speaking' ? v.low * 0.45 + Math.sin(t * 6.5) * v.level * 0.15 : 0;
        rig.yaw = follow(rig.yaw, lookTarget.yaw + wobble(t, 0.9, 1.7, 2.9) * 0.08, 3.2, dt);
        rig.pitch = follow(rig.pitch, lookTarget.pitch + nod + breath * 0.08, 4, dt);
        rig.tilt = follow(rig.tilt, lookTarget.tilt + wobble(t, 0.5, 1.1, 1.9) * 0.1, 2.4, dt);
        set('--yaw', rig.yaw.toFixed(3));
        set('--pitch', rig.pitch.toFixed(3));
        set('--tilt', rig.tilt.toFixed(3));
        set('--head-sx', (1 - Math.abs(rig.yaw) * 0.04).toFixed(4));

        // Hood cloth: lags the head and sways on its own.
        set('--sway', (wobble(t, 0.7, 1.3, 2.3) * 0.6 + rig.yaw * 0.55).toFixed(3));

        // Typing in bursts. Working types almost non-stop; idle every few seconds.
        if (t >= nextBurstAt) {
          burstUntil = t + (isWorking ? 1.4 + Math.random() * 2.4 : 0.8 + Math.random() * 1.4);
          nextBurstAt = burstUntil + (isWorking ? 0.15 + Math.random() * 0.6 : 1.5 + Math.random() * 3);
        }
        const typing = t < burstUntil ? mood.typing : 0;
        const rate = mood.typeRate || 9;
        // Hands tap out of phase; |sin|^3 makes sharp key presses.
        const press = (phase) => typing * Math.abs(Math.sin(t * rate + phase)) ** 3 * (0.65 + 0.35 * Math.sin(t * 3.1 + phase * 2));
        rig.left = follow(rig.left, press(0), 28, dt);
        rig.right = follow(rig.right, press(1.9), 28, dt);
        set('--type-l', rig.left.toFixed(3));
        set('--type-r', rig.right.toFixed(3));
        rig.key = follow(rig.key, (rig.left + rig.right) * 0.5, 12, dt);

        // Screen light on the mask and gloves: flickers, brighter while working.
        const flicker = 0.85 + 0.1 * Math.sin(t * 7.3) * Math.sin(t * 2.1) - (Math.sin(t * 0.7) > 0.985 ? 0.3 : 0);
        set('--flicker', flicker.toFixed(3));
        set('--screen', ((isWorking ? 0.8 : 0.45) + rig.key * 0.4).toFixed(3));
      }

      // Terminal mirrored in the visor; ~15 fps is plenty for a reflection.
      const canvas = canvasRef.current;
      if (canvas && t - paintedAt > 0.066) {
        if (painterCanvas !== canvas) {
          painter = createTerminalPainter(canvas);
          painterCanvas = canvas;
        }
        painter({ time: reducedMotion ? 0 : t * (isWorking ? 1 : 0.4), state: isWorking ? s : 'thinking', glow: live.current.glow, text: TERMINAL_TEXT });
        paintedAt = t;
      }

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

  if (compact) {
    return (
      <div ref={rootRef} className="b0ss-portrait b0ss-portrait--compact" style={style} data-state={state} aria-hidden="true">
        <img className="b0ss-portrait__photo" src={faceUrl} alt="" draggable="false" decoding="async" />
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className="b0ss-portrait"
      style={{ ...style, '--poster': `url(${posterUrl})` }}
      data-state={state}
      data-working={working || undefined}
      data-reduced={reducedMotion || undefined}
      aria-hidden="true"
    >
      <div className="b0ss-portrait__rig">
        <img className="b0ss-portrait__layer b0ss-portrait__plate" src={plateUrl} alt="" draggable="false" decoding="async" />
        <span className="b0ss-portrait__screen-light" />
        <img className="b0ss-portrait__layer b0ss-portrait__hood" src={hoodUrl} alt="" draggable="false" decoding="async" />

        <div className="b0ss-portrait__head">
          <img className="b0ss-portrait__layer" src={headUrl} alt="" draggable="false" decoding="async" />
          <span className="b0ss-portrait__lenses">
            <canvas ref={canvasRef} width={240} height={150} />
            <span className="b0ss-portrait__glint" />
          </span>
          <span className="b0ss-portrait__visor-line" />
          <span className="b0ss-portrait__grille">
            <span className="b0ss-portrait__band b0ss-portrait__band--low" />
            <span className="b0ss-portrait__band b0ss-portrait__band--mid" />
            <span className="b0ss-portrait__band b0ss-portrait__band--high" />
          </span>
        </div>

        <img className="b0ss-portrait__layer b0ss-portrait__hand b0ss-portrait__hand--l" src={handLeftUrl} alt="" draggable="false" decoding="async" />
        <img className="b0ss-portrait__layer b0ss-portrait__hand b0ss-portrait__hand--r" src={handRightUrl} alt="" draggable="false" decoding="async" />
      </div>

      <span className="b0ss-portrait__rim" />
      <span className="b0ss-portrait__motes">
        {MOTES.map(([x, y, delay]) => (
          <i key={`${x}-${y}`} style={{ left: `${x}%`, top: `${y}%`, animationDelay: `-${delay}s` }} />
        ))}
      </span>
      <span className="b0ss-portrait__vignette" />
    </div>
  );
}
