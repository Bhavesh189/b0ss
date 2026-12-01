/*
  Avatar2D.jsx
  ---------------------------------------------------------------------------
  Lightweight SVG version of the B0SS avatar. Used when:
    - the user prefers reduced motion (static glow, gentle opacity only)
    - WebGL is unavailable or its context was lost
    - the avatar is tiny (the header dock), where 3D detail would be wasted
    - while the 3D chunk is still downloading (Suspense fallback)

  Same silhouette as the 3D figure: pointed hood, black visor helmet, a
  glowing eye band and a segmented mouth light bar. The mouth is driven by
  the same audio-level ref, updated through rAF + direct style writes, so
  React never re-renders per frame.
*/

import { useEffect, useId, useRef } from 'react';
import { WORKING_STATES } from './avatarStore';
import useAudioLevel from './useAudioLevel';

const MOUTH_BARS = 7;

// Precomputed bar layout so the JSX stays readable.
const BAR_WIDTH = 3.2;
const BAR_GAP = 2.2;
const BAR_START = 100 - (MOUTH_BARS * BAR_WIDTH + (MOUTH_BARS - 1) * BAR_GAP) / 2;
const BARS = Array.from({ length: MOUTH_BARS }, (_, i) => ({
  id: `bar-${i}`,
  x: BAR_START + i * (BAR_WIDTH + BAR_GAP),
  // 0 at the centre, 1 at the edges: centre follows lows, edges follow highs.
  edge: Math.abs(i - (MOUTH_BARS - 1) / 2) / ((MOUTH_BARS - 1) / 2),
}));

// Short "code" lines for the mini terminal (widths only: it's decorative).
const TERMINAL_LINES = [
  { id: 'l1', width: 46 },
  { id: 'l2', width: 62 },
  { id: 'l3', width: 34 },
  { id: 'l4', width: 54 },
];

export default function Avatar2D({ state = 'idle', streaming = false, reducedMotion = false }) {
  const uid = useId().replace(/:/g, '');
  const audioRef = useAudioLevel({ state, streaming, enabled: true });
  const barRefs = useRef([]);
  const working = WORKING_STATES.includes(state);

  // Mouth bars follow the audio level without React re-renders.
  useEffect(() => {
    let frame = 0;
    const tick = () => {
      const { level, low, mid, high } = audioRef.current;
      BARS.forEach((bar, i) => {
        const el = barRefs.current[i];
        if (!el) return;
        const band = bar.edge < 0.4 ? low : bar.edge < 0.8 ? mid : high;
        const energy = Math.min(1, band * 0.85 + level * 0.35);
        if (reducedMotion) {
          // No movement at all: only brightness changes.
          el.style.opacity = String(0.45 + energy * 0.55);
        } else {
          el.style.transform = `scaleY(${(1 + energy * 3.2 * (1 - bar.edge * 0.4)).toFixed(3)})`;
          el.style.opacity = String(0.55 + energy * 0.45);
        }
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [audioRef, reducedMotion]);

  const glowId = `b0ss-glow-${uid}`;
  const hoodId = `b0ss-hood-${uid}`;
  const faceId = `b0ss-face-${uid}`;

  return (
    <svg
      className="b0ss-avatar2d"
      data-state={state}
      data-working={working || undefined}
      data-reduced={reducedMotion || undefined}
      viewBox="0 0 200 200"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <filter id={glowId} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="2.4" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <linearGradient id={hoodId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#2a2d35" />
          <stop offset="1" stopColor="#14161b" />
        </linearGradient>
        <radialGradient id={faceId} cx="0.5" cy="0.45" r="0.6">
          <stop offset="0" stopColor="#15171c" />
          <stop offset="1" stopColor="#040506" />
        </radialGradient>
      </defs>

      {/* HUD ring behind the head */}
      <circle className="b0ss-avatar2d__halo" cx="100" cy="80" r="70" />

      <g className="b0ss-avatar2d__figure">
        {/* shoulders / cloak */}
        <path
          className="b0ss-avatar2d__cloak"
          d="M14 200 C18 156 52 132 100 130 C148 132 182 156 186 200 Z"
          fill={`url(#${hoodId})`}
        />
        {/* chest seam lights */}
        <path className="b0ss-avatar2d__seam" d="M92 146 L97 176 M108 146 L103 176" />

        <g className="b0ss-avatar2d__head">
          {/* hood with a slight peak */}
          <path
            className="b0ss-avatar2d__hood"
            d="M100 14 C142 16 160 52 158 88 C156 120 142 140 120 150 L80 150 C58 140 44 120 42 88 C40 52 58 16 100 14 Z"
            fill={`url(#${hoodId})`}
          />
          {/* dark opening + helmet */}
          <path
            d="M100 38 C128 38 140 62 138 90 C136 116 122 132 100 134 C78 132 64 116 62 90 C60 62 72 38 100 38 Z"
            fill={`url(#${faceId})`}
          />
          {/* visor glass */}
          <rect className="b0ss-avatar2d__visor" x="68" y="74" width="64" height="20" rx="7" />
          {/* eyes: slanted slits */}
          <g className="b0ss-avatar2d__eyes" filter={`url(#${glowId})`}>
            <path d="M74 80 L95 84 L95 89 L76 87 Z" />
            <path d="M126 80 L105 84 L105 89 L124 87 Z" />
          </g>
          {/* mouth light bar */}
          <g className="b0ss-avatar2d__mouth" filter={`url(#${glowId})`}>
            {BARS.map((bar, i) => (
              <rect
                key={bar.id}
                ref={(el) => {
                  barRefs.current[i] = el;
                }}
                x={bar.x}
                y="110"
                width={BAR_WIDTH}
                height="3"
                rx="1"
              />
            ))}
          </g>
        </g>
      </g>

      {/* mini holographic terminal while working */}
      <g className="b0ss-avatar2d__terminal">
        <rect x="52" y="152" width="96" height="40" rx="5" />
        {TERMINAL_LINES.map((line, i) => (
          <rect key={line.id} className="b0ss-avatar2d__code" x="60" y={160 + i * 7.5} width={line.width} height="3" rx="1.5" />
        ))}
      </g>
    </svg>
  );
}
