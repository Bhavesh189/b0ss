/*
  Avatar.jsx
  ---------------------------------------------------------------------------
  Public entry point for the B0SS avatar.

    import Avatar, { AvatarDock } from './features/avatar/Avatar';

    <Avatar size="lg" />                 // follows the global avatar store
    <Avatar size={220} state="recon" />  // props override the store
    <AvatarDock />                       // compact pill for headers / composer

  The avatar is Bhavesh's hooded bot drawn in SVG (see BotFigure): small it
  shows head to belly with hands (`variant="bust"`, the default); the call
  screen passes `variant="full"` for the whole body. Idle he looks left and
  right and blinks; given work, a laptop slides in, headphones appear and he
  types, with a scene per action on its screen; a finding earns a cap, a gold
  chain and a star-burst. The status line is the live title of the current
  step, sent by the server. Reduced motion keeps a still pose per state; the
  voice line on his face still reacts.
*/

import { useEffect, useMemo, useRef, useState } from 'react';
import BotFigure from './BotFigure';
import { DEFAULT_LABELS, WORKING_STATES, normalizeState, useAvatarActivity } from './avatarStore';
import { useB0ssAvatar } from './avatarImageStore';
import useThemeColors from './useThemeColors';
import './Avatar.css';

/** Named sizes in px. */
const SIZES = Object.assign(Object.create(null), { sm: 96, md: 160, lg: 420 });

/* --- capability checks (run once per page) ------------------------------ */

let webglSupport = null;

/**
 * True if the browser can create a WebGL context. The portrait avatar no
 * longer needs WebGL; this stays exported for callers that feature-detect.
 */
export function hasWebGL() {
  if (webglSupport !== null) return webglSupport;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    webglSupport = Boolean(gl);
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

/**
 * Combine props with the global store: props win when given.
 * `followWork`: while the store shows real work (a hunt running), show that
 * instead of a calm prop state such as a call's 'listening'.
 */
function useResolvedActivity(stateProp, labelProp, followWork = false) {
  const store = useAvatarActivity();
  const storeWorking = WORKING_STATES.includes(store.state);
  if (followWork && storeWorking && (!stateProp || stateProp === 'idle' || stateProp === 'listening')) {
    return { state: store.state, label: store.label, streaming: store.streaming, action: store.action };
  }
  const state = normalizeState(stateProp ?? store.state);
  const label = labelProp ?? (stateProp ? DEFAULT_LABELS[state] : store.label);
  return { state, label, streaming: store.streaming, action: stateProp ? null : store.action };
}

/* ------------------------------------------------------------------------ */
/* Visual only (no status line)                                             */
/* ------------------------------------------------------------------------ */

function AvatarVisual({ px, state, streaming, action, variant }) {
  const reducedMotion = useReducedMotion();
  const colors = useThemeColors();
  // Cycle 22: a per-user custom avatar image replaces the drawn bot on
  // every surface (dock, panel, call-large scales the square master).
  // It is a still (or the user's animated image) — the bot's action
  // scenes do not exist for it and are not faked; the status line
  // still shows the live step. No custom avatar = default bot.
  const { activeUrl } = useB0ssAvatar();
  // Width is fixed in px; CSS may cap it (max-width) and the square follows.
  const style = useMemo(() => ({ width: px, '--avatar-glow': colors.glow }), [px, colors.glow]);

  if (activeUrl) {
    return (
      <div className="b0ss-avatar__visual b0ss-avatar__visual--custom" style={style} data-state={state}>
        <img className="b0ss-avatar__image" src={activeUrl} alt="B0SS" draggable={false} />
      </div>
    );
  }
  return (
    <div className="b0ss-avatar__visual" style={style} data-state={state}>
      <BotFigure px={px} state={state} action={action} streaming={streaming} colors={colors} reducedMotion={reducedMotion} variant={variant} />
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
 * @param {boolean} [props.showName=true]  hide the name when a heading already says it
 * @param {boolean} [props.followWork=false] show live hunt work over a calm prop state
 * @param {'bust'|'full'} [props.variant='bust'] head-to-belly, or the whole body (call screen)
 * @param {string} [props.className]
 */
export default function Avatar({
  size = 'sm',
  state: stateProp,
  label: labelProp,
  name = 'B0SS',
  showStatus = true,
  showName = true,
  followWork = false,
  variant = 'bust',
  className = '',
}) {
  const { state, label, streaming, action } = useResolvedActivity(stateProp, labelProp, followWork);
  const px = typeof size === 'number' ? size : SIZES[size] ?? SIZES.sm;

  return (
    <figure className={`b0ss-avatar ${className}`.trim()} data-state={state}>
      <AvatarVisual px={px} state={state} streaming={streaming} action={action} variant={variant} />
      {showStatus && (
        <figcaption className="b0ss-avatar__status">
          {showName && <span className="b0ss-avatar__name">{name}</span>}
          <StatusLabel state={state} label={label} />
        </figcaption>
      )}
    </figure>
  );
}

/**
 * Status text with a pulsing dot. The text is the live step title
 * ("Scanning ports on api.example.com"); a new title crossfades in over the
 * old one, long ones end in an ellipsis (full text in the tooltip).
 */
export function StatusLabel({ state, label }) {
  const text = label || DEFAULT_LABELS[state] || 'Working…';
  const [shown, setShown] = useState({ current: text, previous: null, key: 0 });
  const timer = useRef(0);
  useEffect(() => {
    setShown((prev) => (prev.current === text ? prev : { current: text, previous: prev.current, key: prev.key + 1 }));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setShown((prev) => ({ ...prev, previous: null })), 320);
    return () => clearTimeout(timer.current);
  }, [text]);

  return (
    <span className="b0ss-avatar__label" data-state={state} title={text}>
      <span className="b0ss-avatar__dot" aria-hidden="true" />
      <span className="b0ss-avatar__label-track">
        {shown.previous && (
          <span className="b0ss-avatar__label-text b0ss-avatar__label-text--out" aria-hidden="true">
            {shown.previous}
          </span>
        )}
        <span key={shown.key} className="b0ss-avatar__label-text b0ss-avatar__label-text--in" role="status" aria-live="polite">
          {shown.current}
        </span>
      </span>
    </span>
  );
}

/**
 * Compact persistent dock: the status text and a small round DP of his head,
 * like an assistant's profile picture. Sits on the right of the header.
 */
export function AvatarDock({ state: stateProp, label: labelProp, name = 'B0SS', className = '', onClick, size = 40 }) {
  const { state, label, streaming, action } = useResolvedActivity(stateProp, labelProp);
  const Tag = onClick ? 'button' : 'div';

  return (
    <Tag
      className={`b0ss-avatar-dock ${className}`.trim()}
      data-state={state}
      onClick={onClick}
      {...(onClick ? { type: 'button' } : {})}
    >
      <span className="b0ss-avatar-dock__text">
        <span className="b0ss-avatar__name">{name}</span>
        <StatusLabel state={state} label={label} />
      </span>
      <span className="b0ss-avatar-dock__dp" style={{ width: size, height: size }}>
        <AvatarVisual px={size} state={state} streaming={streaming} action={action} />
      </span>
    </Tag>
  );
}
