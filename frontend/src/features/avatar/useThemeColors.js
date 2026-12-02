/*
  useThemeColors.js
  ---------------------------------------------------------------------------
  Reads the active theme's colours from CSS custom properties on <html> and
  re-reads them whenever `data-theme` or `data-color` changes. The avatar's
  neon always follows the user's chosen theme this way, with nothing
  hard-coded.
*/

import { useEffect, useState } from 'react';

const FALLBACK = {
  accent: '#c6ff3d',
  brand: '#c6ff3d',
  bg: '#09090b',
  surface: '#111113',
  text: '#ededef',
};

/* --- tiny colour helpers (no three.js here so the 2D chunk stays small) --- */

let probe = null;

/** Normalise any CSS colour string to [r, g, b] in 0..255. */
export function parseColor(value, fallback = '#000000') {
  if (typeof document === 'undefined') return hexToRgb(fallback);
  if (!probe) probe = document.createElement('canvas').getContext('2d');
  if (!probe) return hexToRgb(fallback);
  probe.fillStyle = fallback;
  probe.fillStyle = (value || '').trim() || fallback; // invalid values are ignored by canvas
  const normalised = probe.fillStyle; // "#rrggbb" or "rgba(r, g, b, a)"
  if (normalised.startsWith('#')) return hexToRgb(normalised);
  const nums = normalised.match(/[\d.]+/g) || [0, 0, 0];
  return nums.slice(0, 3).map(Number);
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex([r, g, b]) {
  return `#${[r, g, b].map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`;
}

/** Relative luminance 0..1 (sRGB, WCAG formula). */
export function luminance([r, g, b]) {
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Keep the hue, but force HSL lightness into [min, max] (for neon on black). */
function clampLightness([r, g, b], min, max) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const hi = Math.max(rn, gn, bn);
  const lo = Math.min(rn, gn, bn);
  let h = 0;
  let s = 0;
  let l = (hi + lo) / 2;
  if (hi !== lo) {
    const d = hi - lo;
    s = l > 0.5 ? d / (2 - hi - lo) : d / (hi + lo);
    if (hi === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (hi === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h /= 6;
  }
  l = Math.min(max, Math.max(min, l));
  // HSL -> RGB
  const hue = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue(p, q, h + 1 / 3) * 255, hue(p, q, h) * 255, hue(p, q, h - 1 / 3) * 255];
}

/**
 * How far to rotate a photo whose light has hue `baseHue` so it matches
 * `color`, plus a saturation factor (near-grey themes get a neutral light).
 * @returns {{ deg: number, saturation: number }}
 */
export function hueShiftFor(color, baseHue) {
  const [r, g, b] = parseColor(color, FALLBACK.accent).map((c) => c / 255);
  const hi = Math.max(r, g, b);
  const lo = Math.min(r, g, b);
  const d = hi - lo;
  if (d < 0.08) return { deg: 0, saturation: 0 };
  let h;
  if (hi === r) h = ((g - b) / d) % 6;
  else if (hi === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  const hue = (h * 60 + 360) % 360;
  let deg = hue - baseHue;
  if (deg > 180) deg -= 360;
  if (deg < -180) deg += 360;
  return { deg: Math.round(deg), saturation: 1 };
}

/** Snapshot the theme from computed styles. */
export function readThemeColors() {
  if (typeof document === 'undefined') {
    return { ...FALLBACK, glow: FALLBACK.accent, isDark: true };
  }
  const css = getComputedStyle(document.documentElement);
  const read = (name) => css.getPropertyValue(`--${name}`).trim() || FALLBACK[name];
  const raw = {
    accent: read('accent'),
    brand: read('brand'),
    bg: read('bg'),
    surface: read('surface'),
    text: read('text'),
  };
  const rgb = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, parseColor(v, FALLBACK[k])]));
  const isDark = luminance(rgb.bg) < 0.35;

  // The visor sits on a black helmet in every theme, so it needs a *bright*
  // version of the theme colour. Use whichever of accent/brand is brighter,
  // then lift its lightness so dark light-theme accents still glow.
  const base = luminance(rgb.brand) > luminance(rgb.accent) ? rgb.brand : rgb.accent;
  const glow = rgbToHex(clampLightness(base, 0.55, 0.78));

  return {
    accent: rgbToHex(rgb.accent),
    brand: rgbToHex(rgb.brand),
    bg: rgbToHex(rgb.bg),
    surface: rgbToHex(rgb.surface),
    text: rgbToHex(rgb.text),
    glow,
    isDark,
  };
}

/** React hook: theme colours that update live when the theme changes. */
export default function useThemeColors() {
  const [colors, setColors] = useState(readThemeColors);

  useEffect(() => {
    const update = () => {
      const next = readThemeColors();
      setColors((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    update(); // styles may have loaded after the first render
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-color', 'class', 'style'],
    });
    return () => observer.disconnect();
  }, []);

  return colors;
}
