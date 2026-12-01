/*
  Avatar.jsx
  ---------------------------------------------------------------------------
  Public entry point for the B0SS avatar.

    import Avatar, { AvatarDock } from './features/avatar/Avatar';

    <Avatar size="lg" />                 // follows the global avatar store
    <Avatar size={220} state="recon" />  // props override the store
    <AvatarDock />                       // compact pill for headers / composer

  The 3D scene is lazy-loaded (its own chunk). The SVG avatar shows while it
  loads, and is used permanently for reduced motion, missing WebGL or tiny
  sizes.
*/

import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import Avatar2D from './Avatar2D';
import { DEFAULT_LABELS, normalizeState, useAvatarActivity } from './avatarStore';
import useThemeColors from './useThemeColors';
import './Avatar.css';

const AvatarScene3D = lazy(() => import('./AvatarScene3D.jsx'));

/** Named sizes in px. */
const SIZES = { sm: 96, md: 180, lg: 320 };

/** Below this size the 3D detail is invisible, so the SVG is used instead. */
const MIN_3D_SIZE = 64;

/* --- capability checks (run once per page) ------------------------------ */

let webglSupport = null;

/** True if the browser can create a WebGL context. */
export function hasWebGL() {
  if (webglSupport !== null) return webglSupport;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    webglSupport = Boolean(gl);
    // Release the probe context right away; browsers cap live contexts.
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    webglSupport = false;
  }
  return webglSupport;
}

const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';

/** Live prefers-reduced-motion flag. */
function useReducedMotion() {
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined' && window.matchMedia?.(REDUCED_QUERY).matches,
  );
  useEffect(() => {
    const query = window.matchMedia?.(REDUCED_QUERY);
    if (!query) return undefined;
    const onChange = () => setReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return Boolean(reduced);
}

/** Combine props with the global store: props win when given. */
function useResolvedActivity(stateProp, labelProp) {
  const store = useAvatarActivity();
  const state = normalizeState(stateProp ?? store.state);
  const label = labelProp ?? (stateProp ? DEFAULT_LABELS[state] : store.label);
  return { state, label, streaming: store.streaming };
}

/* ------------------------------------------------------------------------ */
/* Visual only (no status line)                                             */
/* ------------------------------------------------------------------------ */

function AvatarVisual({ px, state, streaming, renderer = 'auto' }) {
  const reducedMotion = useReducedMotion();
  const colors = useThemeColors();
  const [contextLost, setContextLost] = useState(false);

  const use3D =
    renderer !== '2d' &&
    !reducedMotion &&
    !contextLost &&
    hasWebGL() &&
    (renderer === '3d' || px >= MIN_3D_SIZE);

  const fallback = <Avatar2D state={state} streaming={streaming} reducedMotion={reducedMotion} />;

  // The glow colour is exposed to CSS so the SVG matches the 3D neon.
  const style = useMemo(() => ({ width: px, height: px, '--avatar-glow': colors.glow }), [px, colors.glow]);

  return (
    <div className="b0ss-avatar__visual" style={style} data-state={state}>
      {use3D ? (
        <Suspense fallback={fallback}>
          <AvatarScene3D state={state} streaming={streaming} onContextLost={() => setContextLost(true)} />
        </Suspense>
      ) : (
        fallback
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------ */
/* Public components                                                        */
/* ------------------------------------------------------------------------ */

/**
 * The B0SS avatar with an optional status line.
 *
 * @param {object} props
 * @param {'sm'|'md'|'lg'|number} [props.size='sm'] named size or px
 * @param {string} [props.state]  overrides the store state
 * @param {string} [props.label]  overrides the status text
 * @param {string} [props.name='B0SS']
 * @param {boolean} [props.showStatus=true]
 * @param {'auto'|'3d'|'2d'} [props.renderer='auto'] force a renderer
 * @param {string} [props.className]
 */
export default function Avatar({
  size = 'sm',
  state: stateProp,
  label: labelProp,
  name = 'B0SS',
  showStatus = true,
  renderer = 'auto',
  className = '',
}) {
  const { state, label, streaming } = useResolvedActivity(stateProp, labelProp);
  const px = typeof size === 'number' ? size : SIZES[size] ?? SIZES.sm;

  return (
    <figure className={`b0ss-avatar ${className}`.trim()} data-state={state}>
      <AvatarVisual px={px} state={state} streaming={streaming} renderer={renderer} />
      {showStatus && (
        <figcaption className="b0ss-avatar__status">
          <span className="b0ss-avatar__name">{name}</span>
          <StatusLabel state={state} label={label} />
        </figcaption>
      )}
    </figure>
  );
}

/** Small mono status text with a pulsing dot. */
function StatusLabel({ state, label }) {
  return (
    <span className="b0ss-avatar__label" data-state={state} role="status" aria-live="polite">
      <span className="b0ss-avatar__dot" aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * Compact persistent dock: a 36px avatar, the name and the status.
 * Sits in a header or above the composer.
 */
export function AvatarDock({ state: stateProp, label: labelProp, name = 'B0SS', className = '', onClick }) {
  const { state, label, streaming } = useResolvedActivity(stateProp, labelProp);
  const Tag = onClick ? 'button' : 'div';

  return (
    <Tag
      className={`b0ss-avatar-dock ${className}`.trim()}
      data-state={state}
      onClick={onClick}
      {...(onClick ? { type: 'button' } : {})}
    >
      <AvatarVisual px={36} state={state} streaming={streaming} renderer="2d" />
      <span className="b0ss-avatar-dock__text">
        <span className="b0ss-avatar__name">{name}</span>
        <StatusLabel state={state} label={label} />
      </span>
    </Tag>
  );
}
