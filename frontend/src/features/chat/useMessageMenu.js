/*
  useMessageMenu
  ---------------------------------------------------------------------------
  Wires one message bubble to the message menu:
    - contextMenuProps: spread on the bubble. Right-click opens the menu at
      the cursor; Shift+F10 / the context-menu key opens it from the keyboard
      (the bubble is focusable for that). Right-clicking a link, a field, or
      text you have selected keeps the browser's own menu.
    - openSheet(): call from the long-press handler on phones.
    - menu: render <MessageMenu {...menu} /> when it's not null.
  Copy / Copy as Markdown / Select text are handled here; the rest go to
  `onAction(id)` so the bubble decides (reply, edit, delete, …).
*/
import { useCallback, useRef, useState } from 'react';
import { toast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { markdownToText, keepNativeMenu } from './menuOptions';

export function useMessageMenu({ items, text, onAction }) {
  const [menu, setMenu] = useState(null); // { point, variant }
  const contentRef = useRef(null);

  const close = useCallback(() => setMenu(null), []);

  const open = (point, variant) => {
    if (!items.length) return;
    setMenu({ point, variant });
  };

  const onSelect = async (id) => {
    if (id === 'copy' || id === 'copyMarkdown') {
      try {
        await navigator.clipboard.writeText(id === 'copy' ? markdownToText(text) : String(text ?? ''));
        toast.show(t('messageMenu.copied'));
      } catch {
        // Clipboard blocked: fall back to selecting the text so Ctrl+C works
        selectText(contentRef.current);
      }
      return;
    }
    if (id === 'select') {
      selectText(contentRef.current);
      return;
    }
    onAction(id);
  };

  const onContextMenu = (event) => {
    // A long-press on a touch screen is handled by the long-press sheet
    if (event.defaultPrevented || event.nativeEvent?.sourceCapabilities?.firesTouchEvents) return;
    const target = event.target;
    const selection = window.getSelection?.();
    const hasSelection = Boolean(selection && !selection.isCollapsed && String(selection).trim());
    const keepNative = keepNativeMenu({
      isLink: Boolean(target.closest?.('a[href]')),
      isEditable: Boolean(target.closest?.('input, textarea, select, [contenteditable="true"]')),
      hasSelection,
    });
    if (keepNative || !items.length) return;
    event.preventDefault();
    // Keyboard-opened context menus report (0,0): anchor to the bubble instead
    if (event.clientX === 0 && event.clientY === 0) {
      const rect = event.currentTarget.getBoundingClientRect();
      open({ x: rect.left + 16, y: rect.top + 16 }, 'popover');
    } else {
      open({ x: event.clientX, y: event.clientY }, 'popover');
    }
  };

  const onKeyDown = (event) => {
    if (event.target !== event.currentTarget) return;
    if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      open({ x: rect.left + 16, y: rect.top + 16 }, 'popover');
    }
  };

  return {
    menu: menu && { ...menu, items, onSelect, onClose: close },
    isOpen: Boolean(menu),
    openSheet: () => open(null, 'sheet'),
    contentRef,
    contextMenuProps: {
      onContextMenu,
      onKeyDown,
      tabIndex: items.length ? 0 : undefined,
      'data-menu-anchor': '',
      'aria-haspopup': items.length ? 'menu' : undefined,
    },
  };
}

function selectText(node) {
  if (!node) return;
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}
