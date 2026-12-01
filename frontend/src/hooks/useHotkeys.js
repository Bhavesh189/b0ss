import { useEffect, useRef } from 'react';

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

export function shortcutLabel({ key, mod, shift }) {
  return [mod && (isMac ? '⌘' : 'Ctrl'), shift && (isMac ? '⇧' : 'Shift'), key.toUpperCase()]
    .filter(Boolean)
    .join(isMac ? '' : '+');
}

function matches(event, { key, mod = false, shift = false }) {
  const modPressed = isMac ? event.metaKey : event.ctrlKey;
  return event.key.toLowerCase() === key && modPressed === mod && event.shiftKey === shift;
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
        if (!matches(event, shortcut)) continue;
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
