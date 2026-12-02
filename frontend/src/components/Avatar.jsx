import { useEffect, useState } from 'react';
import './Avatar.css';

/** First letter of the name ("Bhavesh Sharma" → "B"). */
export function avatarLetter(name = '') {
  const letter = String(name).trim().match(/\p{L}|\p{N}/u)?.[0];
  return letter ? letter.toLocaleUpperCase() : '?';
}

/** Stable hue per name, so each person keeps the same circle colour. */
function hueFor(name = '') {
  let hash = 0;
  for (const ch of String(name)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return hash % 360;
}

/**
 * Round user avatar: the profile photo (e.g. Google) when there is one, else
 * the first letter of the name in a coloured circle. Falls back to the letter
 * if the photo fails to load. Google photos load without a referrer.
 */
export default function Avatar({ name, src, size = 32, className = '' }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  const showPhoto = Boolean(src) && !failed;

  return (
    <span
      className={`avatar ${showPhoto ? '' : 'avatar--letter'} ${className}`.trim()}
      style={{ '--avatar-size': `${size}px`, '--avatar-hue': hueFor(name) }}
      aria-hidden="true"
    >
      {showPhoto ? (
        <img src={src} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" draggable="false" onError={() => setFailed(true)} />
      ) : (
        avatarLetter(name)
      )}
    </span>
  );
}
