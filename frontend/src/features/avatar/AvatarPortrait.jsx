/*
  AvatarPortrait.jsx
  ---------------------------------------------------------------------------
  The B0SS avatar: a photoreal hooded operator in a tactical mask, brought to
  life in 2.5D. Everything moving is a thin layer over one optimised photo:

    body      – breathing + slow head drift + pointer parallax (CSS vars)
    visor     – a glowing light line that flickers, and a HUD sweep while
                the agent is working
    grille    – the mask's voice grille lights up from inside with the real
                voice level (TTS AnalyserNode via useAudioLevel), split into
                low / mid / high bands so it "talks" instead of blinking
    laptop    – a floating terminal rises in front of the chest while the
                agent works, and casts its light up onto the mask
    ambience  – rim light, dust particles, scanline, vignette

  Per-frame values are written straight to CSS custom properties on the root
  element, so React never re-renders during animation. The loop sleeps when
  the avatar is off screen or the tab is hidden.

  The photo's lime rim light is hue-shifted to the active theme, so the
  avatar matches every colour theme without separate images.
*/

import { useEffect, useMemo, useRef } from 'react';
import portraitUrl from './assets/b0ss-portrait.webp';
import faceUrl from './assets/b0ss-face.webp';
import { WORKING_STATES } from './avatarStore';
import { createTerminalPainter } from './terminalCanvas';
import useAudioLevel from './useAudioLevel';
import { hueShiftFor } from './useThemeColors';
import './AvatarPortrait.css';

/** Below this size only the face crop is shown (dock, small chips). */
const COMPACT_MAX = 88;

/** The laptop screen is always dark, so its text is always light. */
const TERMINAL_TEXT = '#d4dae2';

/** Hue of the photo's rim light, measured from the source image. */
const PHOTO_HUE = 82;

/** A handful of dust motes; positions are fixed so the layout never jumps. */
const MOTES = [
  [12, 70, 0], [22, 30, 2.4], [80, 22, 1.2], [88, 64, 3.6],
  [68, 84, 0.8], [30, 88, 4.4], [50, 12, 2], [6, 46, 5.2],
];

export default function AvatarPortrait({ px, state, streaming, colors, reducedMotion }) {
  const rootRef = useRef(null);
  const canvasRef = useRef(null);
  const compact = px <= COMPACT_MAX;
  const working = WORKING_STATES.includes(state);

  const voice = useAudioLevel({ state, streaming, enabled: true });

  // Latest props for the animation loop.
  const live = useRef({ state, working, glow: colors.glow, text: TERMINAL_TEXT });
  live.current = { state, working, glow: colors.glow, text: TERMINAL_TEXT };

  const style = useMemo(() => {
    const { deg, saturation } = hueShiftFor(colors.glow, PHOTO_HUE);
    return { '--hue-shift': `${deg}deg`, '--rim-sat': saturation, '--avatar-glow': colors.glow };
  }, [colors.glow]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;

    let frame = 0;
    let visible = true;
    let painter = null;
    let painterCanvas = null;
    const pointer = { x: 0, y: 0 };
    const eased = { x: 0, y: 0 };
    const start = performance.now();

    // Pointer parallax: the figure turns very slightly toward the cursor.
    const onPointer = (event) => {
      const rect = root.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      pointer.x = Math.max(-1, Math.min(1, (event.clientX - cx) / (window.innerWidth / 2)));
      pointer.y = Math.max(-1, Math.min(1, (event.clientY - cy) / (window.innerHeight / 2)));
    };
    if (!reducedMotion && !compact) window.addEventListener('pointermove', onPointer, { passive: true });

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
      const v = voice.current;

      // Voice → grille light.
      set('--voice', v.level.toFixed(3));
      set('--v-low', v.low.toFixed(3));
      set('--v-mid', v.mid.toFixed(3));
      set('--v-high', v.high.toFixed(3));

      if (!reducedMotion && !compact) {
        // Idle drift (always alive) + eased pointer follow.
        eased.x += (pointer.x - eased.x) * 0.05;
        eased.y += (pointer.y - eased.y) * 0.05;
        const driftX = Math.sin(t * 0.31) * 0.35 + Math.sin(t * 0.13 + 1.7) * 0.25;
        const driftY = Math.sin(t * 0.23 + 0.6) * 0.3;
        set('--px', (eased.x * 0.7 + driftX * 0.3).toFixed(3));
        set('--py', (eased.y * 0.7 + driftY * 0.3).toFixed(3));
        // Light flicker on the visor: mostly steady, the odd quick dip.
        const flicker = 0.88 + 0.12 * Math.sin(t * 7.3) * Math.sin(t * 2.1) - (Math.sin(t * 0.7) > 0.985 ? 0.35 : 0);
        set('--flicker', flicker.toFixed(3));
      }

      // Laptop terminal.
      const canvas = canvasRef.current;
      if (live.current.working && canvas) {
        if (painterCanvas !== canvas) {
          painter = createTerminalPainter(canvas);
          painterCanvas = canvas;
        }
        painter({ time: reducedMotion ? 0 : t, state: live.current.state, glow: live.current.glow, text: live.current.text });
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
      window.removeEventListener('pointermove', onPointer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [voice, reducedMotion, compact]);

  return (
    <div
      ref={rootRef}
      className={`b0ss-portrait ${compact ? 'b0ss-portrait--compact' : ''}`}
      style={style}
      data-state={state}
      data-working={working || undefined}
      data-reduced={reducedMotion || undefined}
      aria-hidden="true"
    >
      <div className="b0ss-portrait__body">
        <img
          className="b0ss-portrait__photo"
          src={compact ? faceUrl : portraitUrl}
          alt=""
          draggable="false"
          decoding="async"
        />
        {!compact && (
          <>
            <span className="b0ss-portrait__visor-line" />
            <span className="b0ss-portrait__visor-hud" />
            <span className="b0ss-portrait__screen-light" />
          </>
        )}
        <span className="b0ss-portrait__grille">
          <span className="b0ss-portrait__band b0ss-portrait__band--low" />
          <span className="b0ss-portrait__band b0ss-portrait__band--mid" />
          <span className="b0ss-portrait__band b0ss-portrait__band--high" />
        </span>
      </div>

      {!compact && (
        <>
          <span className="b0ss-portrait__rim" />
          <span className="b0ss-portrait__motes">
            {MOTES.map(([x, y, delay]) => (
              <i key={`${x}-${y}`} style={{ left: `${x}%`, top: `${y}%`, animationDelay: `-${delay}s` }} />
            ))}
          </span>
          <span className="b0ss-portrait__scan" />
          <div className="b0ss-portrait__laptop">
            <div className="b0ss-portrait__laptop-screen">
              <canvas ref={canvasRef} width={480} height={300} />
            </div>
            <div className="b0ss-portrait__laptop-deck" />
          </div>
        </>
      )}
      <span className="b0ss-portrait__vignette" />
    </div>
  );
}
