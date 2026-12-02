/*
  The three B0SS logo marks, drawn on a 32 x 32 grid.
  Colours come from CSS (.brand-mark__tile / __glyph / __accent), so the same
  shapes work in both themes. Pick the active one with BRAND.mark in config/app.js.
  Source files and the comparison sheet live in /brand.
*/

// A · Zero Cursor: the 0 from the name with a terminal cursor waiting inside
function ZeroCursor() {
  return (
    <>
      <rect className="brand-mark__tile" width="32" height="32" rx="8" />
      <rect className="brand-mark__glyph" x="9" y="6" width="14" height="20" rx="7" fill="none" strokeWidth="3.2" />
      <rect className="brand-mark__accent brand-mark__cursor" x="13.4" y="15.6" width="5.2" height="6.2" rx="1" />
    </>
  );
}

// B · Crown Prompt: three rising bars (a crown, a voice level) over a prompt underline
function CrownPrompt() {
  return (
    <>
      <rect className="brand-mark__tile" width="32" height="32" rx="8" />
      <path className="brand-mark__glyph-fill" d="M6.5 22V14.2L11.6 11V22Z M13.6 22V9.6L16 6.6L18.4 9.6V22Z M20.4 22V11L25.5 14.2V22Z" />
      <rect className="brand-mark__accent brand-mark__cursor" x="6.5" y="24.4" width="19" height="3" rx="1.2" />
    </>
  );
}

// C · Shield Zero: a slashed programmer's zero inside a shield
function ShieldZero() {
  return (
    <>
      <path className="brand-mark__tile" d="M16 2.2L27.6 6.4V15.4C27.6 22.4 22.7 27.4 16 29.8C9.3 27.4 4.4 22.4 4.4 15.4V6.4Z" />
      <rect className="brand-mark__glyph" x="11.2" y="8.6" width="9.6" height="14.6" rx="4.8" fill="none" strokeWidth="2.7" />
      <path className="brand-mark__accent-stroke brand-mark__cursor" d="M19.6 9.4L12.4 22.4" strokeWidth="2.7" strokeLinecap="round" />
    </>
  );
}

// Hood (final logo, 2026-12-03): the hooded bot head with two lime eyes.
// Transparent: no tile, so it sits on light and dark themes alike.
export const HOOD_PATHS = Object.freeze({
  hood: 'M16 1.6C22.6 1.6 27.2 8.4 28.9 15C29.9 19.2 29.6 22.4 26.6 25C23.1 27.8 19.2 29.2 16 30.4C12.8 29.2 8.9 27.8 5.4 25C2.4 22.4 2.1 19.2 3.1 15C4.8 8.4 9.4 1.6 16 1.6Z',
  rim: 'M16 8.6C20.2 8.6 24.6 11.8 26.6 16.4C27.8 19 27.3 21 25.2 22.8C22.4 25.2 18.8 27.2 16 28.9C13.2 27.2 9.6 25.2 6.8 22.8C4.7 21 4.2 19 5.4 16.4C7.4 11.8 11.8 8.6 16 8.6Z',
  face: 'M16 10.4C19.6 10.4 23.2 13.1 24.9 16.8C25.8 18.8 25.4 20.3 23.8 21.7C21.4 23.8 18.4 25.6 16 27.2C13.6 25.6 10.6 23.8 8.2 21.7C6.6 20.3 6.2 18.8 7.1 16.8C8.8 13.1 12.4 10.4 16 10.4Z',
  eyeL: 'M10.2 16.6L14.2 17.9A2 2 0 0 1 10.2 16.6Z',
  eyeR: 'M21.8 16.6L17.8 17.9A2 2 0 0 0 21.8 16.6Z',
});

function Hood() {
  return (
    <>
      <path className="brand-mark__hood" d={HOOD_PATHS.hood} />
      <path className="brand-mark__rim" d={HOOD_PATHS.rim} />
      <path className="brand-mark__face" d={HOOD_PATHS.face} />
      <g className="brand-mark__eyes brand-mark__cursor">
        <path className="brand-mark__eye" d={HOOD_PATHS.eyeL} />
        <path className="brand-mark__eye" d={HOOD_PATHS.eyeR} />
      </g>
    </>
  );
}

export const MARKS = Object.freeze({
  hood: Hood,
  zeroCursor: ZeroCursor,
  crownPrompt: CrownPrompt,
  shieldZero: ShieldZero,
});
