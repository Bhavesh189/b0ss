// "Type anywhere": on pages with the composer, a printable key pressed while
// focus is elsewhere goes to the composer (the first keystroke is kept).
// Pure decision function so it can be tested without a browser.

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
// Anything open on top of the page: native <dialog> modals, Radix dialogs
// (command palette), the avatar sheet, open menus, and the call screen.
const OVERLAY = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], .call-screen';
// Space/keys on these keep their own meaning (Space clicks a button)
const ACTIVATES_ON_SPACE = 'button, a[href], summary, [role="button"], [role="checkbox"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"]';

/** One printable character (any script, incl. Devanagari and emoji), not "Enter"/"Tab"/"F1"... */
export function isPrintableKey(key) {
  return typeof key === 'string' && key.length > 0 && [...key].length === 1 && key !== '\u0000';
}

/**
 * Should this keydown be redirected into the composer?
 * @param {KeyboardEvent} event
 * @param {{ doc?: Document, composer?: HTMLElement|null }} ctx
 */
export function shouldTypeIntoComposer(event, { doc = globalThis.document, composer } = {}) {
  if (!event || event.defaultPrevented || event.repeat) return false;
  if (event.isComposing || event.keyCode === 229) return false; // IME composition
  const altGraph = event.getModifierState?.('AltGraph');
  if ((event.ctrlKey || event.metaKey || event.altKey) && !altGraph) return false; // shortcuts
  if (!isPrintableKey(event.key)) return false;
  if (!composer || composer.disabled || composer.readOnly) return false;
  if (!composer.isConnected || composer.getClientRects?.().length === 0) return false; // not on screen
  const active = doc?.activeElement;
  if (active && active !== doc.body && active.closest) {
    if (active === composer) return false;
    if (active.closest(EDITABLE)) return false;
    if (event.key === ' ' && active.closest(ACTIVATES_ON_SPACE)) return false;
  }
  if (hasOpenOverlay(doc)) return false;
  return true;
}

// Closed sheets can stay in the DOM (aria-hidden / inert / not displayed): only a visible one counts
function hasOpenOverlay(doc) {
  const found = doc?.querySelectorAll?.(OVERLAY) ?? [];
  return [...found].some((el) => !el.closest?.('[aria-hidden="true"], [inert]') && (el.getClientRects?.().length ?? 1) > 0);
}
