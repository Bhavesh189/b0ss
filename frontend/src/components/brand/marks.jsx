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

export const MARKS = Object.freeze({
  zeroCursor: ZeroCursor,
  crownPrompt: CrownPrompt,
  shieldZero: ShieldZero,
});
