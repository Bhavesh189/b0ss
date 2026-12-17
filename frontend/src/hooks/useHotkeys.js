import { useEffect, useRef } from 'react';

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

export function shortcutLabel({ key, mod, shift }) {
  return [mod && (isMac ? '⌘' : 'Ctrl'), shift && (isMac ? '⇧' : 'Shift'), key.toUpperCase()]
    .filter(Boolean)
    .join(isMac ? '' : '+');
}

export function matchesHotkey(event, { key, mod = false, shift = false }, mac = isMac) {
  // Held keys auto-repeat: a toggle shortcut must fire once per press,
  // not flicker the sidebar/palette for as long as the key is down.
  // Alt/AltGraph combos and IME composition are the user's text input,
  // never a shortcut (Ctrl+Alt+K on some layouts types a character).
  if (!event || event.repeat || event.altKey || event.isComposing) return false;
  if (typeof event.key !== 'string') return false;
  const modPressed = Boolean(mac ? event.metaKey : event.ctrlKey);
  const otherMod = Boolean(mac ? event.ctrlKey : event.metaKey);
  return event.key.toLowerCase() === key && modPressed === mod && !otherMod && Boolean(event.shiftKey) === shift;
}

function isTyping(target) {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

/*
  useHotkeys([[SHORTCUTS.commandPalette, openPalette], ...])
  Shortcuts without a modifier are ignored while the user is typing.
*/
export function useHotkeys(bindings) {
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;

  useEffect(() => {
    const handleKeyDown = (event) => {
      for (const [shortcut, handler] of bindingsRef.current) {
        if (!matchesHotkey(event, shortcut)) continue;
        if (!shortcut.mod && isTyping(event.target)) continue;
        event.preventDefault();
        handler(event);
        return;
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);
}
