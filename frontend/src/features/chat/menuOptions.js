/*
  menuOptions.js
  ---------------------------------------------------------------------------
  Pure helpers for the message menu (right-click on desktop, long-press on a
  phone). Unit-tested in test/messageMenu.test.mjs; no React or DOM here.

  - menuItems(): which options a message gets. This menu is the ONLY place
    message actions live: nothing is shown under or beside a message (no
    hover toolbar, no like / dislike, no visible regenerate).
      B0SS:  Reply, React, Copy text, Copy as Markdown, Select text,
             Save to Library, Regenerate (latest reply only).
      Yours: Reply, React (only if the backend ever allows reacting to your
             own messages — it doesn't today), Copy text, Copy as Markdown,
             Select text, Edit and resend, Delete.
    There is deliberately NO share option.
  - clampMenu(): keeps the menu fully inside the viewport near the cursor.
  - keepNativeMenu(): right-clicking a link, an input, or text the user has
    selected keeps the browser's own menu (copy link, paste, …).
  - markdownToText(): "Copy text" gives clean text without Markdown marks.
*/
import { capText } from '../../utils/format.js';

/**
 * @param {object} message
 * @param {{ canReply?: boolean, canReact?: boolean, canReactOwn?: boolean, canRegenerate?: boolean, canEdit?: boolean, canDelete?: boolean, canSave?: boolean }} can
 * @returns {{ id: string, icon: string, tone?: 'danger', divider?: boolean }[]}
 */
export function menuItems(message, can = {}) {
  if (!message || message.isStreaming) return [];
  const mine = message.role === 'user';
  const hasText = Boolean(String(message.content ?? '').trim());
  const items = [];
  if (can.canReply) items.push({ id: 'reply', icon: 'reply' });
  if (mine ? can.canReactOwn : can.canReact) items.push({ id: 'react', icon: 'smile' });
  if (hasText) {
    items.push({ id: 'copy', icon: 'copy', divider: items.length > 0 });
    items.push({ id: 'copyMarkdown', icon: 'copyMarkdown' });
    items.push({ id: 'select', icon: 'selectText' });
  }
  if (mine) {
    if (can.canEdit && hasText) items.push({ id: 'edit', icon: 'edit', divider: true });
    if (can.canDelete) items.push({ id: 'delete', icon: 'trash', tone: 'danger', divider: !(can.canEdit && hasText) });
  } else {
    const canSave = can.canSave && hasText;
    if (canSave) items.push({ id: 'save', icon: 'saveToLibrary', divider: true });
    if (can.canRegenerate) items.push({ id: 'regenerate', icon: 'refresh', divider: !canSave });
  }
  return items;
}

/**
 * Places a menu of `size` at the cursor `point`, flipped / shifted so it never
 * leaves the `viewport` (with `margin` px of breathing room).
 */
export function clampMenu(point, size, viewport, margin = 8) {
  const w = Math.max(0, size.width);
  const h = Math.max(0, size.height);
  let left = point.x;
  let top = point.y;
  if (left + w + margin > viewport.width) left = Math.max(margin, point.x - w); // open to the left of the cursor
  if (top + h + margin > viewport.height) top = Math.max(margin, point.y - h); // open above the cursor
  left = Math.min(Math.max(margin, left), Math.max(margin, viewport.width - w - margin));
  top = Math.min(Math.max(margin, top), Math.max(margin, viewport.height - h - margin));
  return { left: Math.round(left), top: Math.round(top) };
}

/**
 * Should this right-click keep the browser's normal menu?
 * @param {{ tag?: string, isLink?: boolean, isEditable?: boolean, hasSelection?: boolean }} target
 */
export function keepNativeMenu({ isLink = false, isEditable = false, hasSelection = false } = {}) {
  return Boolean(isLink || isEditable || hasSelection);
}

/** Markdown -> plain readable text (for "Copy text"). */
export function markdownToText(md) {
  let s = String(md ?? '').replace(/\r\n/g, '\n');
  // Fenced code: keep the code, drop the fences / language tag
  s = s.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => code.replace(/\n$/, ''));
  s = s.replace(/`([^`\n]+)`/g, '$1');
  // '[' excluded from link text and '(' from the URL, same as the renderer:
  // otherwise bracket spam makes each '[' rescan to end of text (quadratic)
  // and "Copy text" freezes the tab on a crafted message.
  s = s.replace(/!\[([^\[\]]*)\]\([^)(]*\)/g, '$1');
  s = s.replace(/\[([^\[\]]+)\]\(([^)(]+)\)/g, '$1 ($2)');
  s = s.replace(/^#{1,6}[ \t]+/gm, '');
  s = s.replace(/^[ \t]{0,3}>[ \t]?/gm, '');
  s = s.replace(/^([ \t]*)[-*+][ \t]+\[( |x|X)\][ \t]+/gm, '$1');
  s = s.replace(/^([ \t]*)[-*+][ \t]+/gm, '$1• ');
  s = s.replace(/(\*\*|__)(.+?)\1/g, '$2');
  s = s.replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1$2');
  s = s.replace(/(^|[^_\w])_(?!\s)([^_\n]+?)_(?!\w)/g, '$1$2');
  s = s.replace(/~~(.+?)~~/g, '$1');
  // Table separators |---|---| go; pipes become gaps
  s = s.replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, '');
  s = s.replace(/^\s*\|(.*)\|\s*$/gm, (_, row) => row.split('|').map((c) => c.trim()).join('\t'));
  s = s.replace(/^\s*([-*_])\1{2,}\s*$/gm, '');
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

/** File name for "Save to Library": first words of the reply, safe for any OS. */
export function libraryFileName(text, now = new Date()) {
  // Combining marks (\p{M}) stay: they ARE the matra/virama of a Hindi
  // word, and stripping them saved किताब हिन्दी as क-त-ब-ह-न-द. A mark
  // with no base letter (start of a word) is dropped instead.
  const words = markdownToText(text)
    .replace(/[^\p{L}\p{M}\p{N}\s-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/^[\p{M}-]+/u, '').replace(/-+$/, ''))
    .filter(Boolean)
    .slice(0, 6)
    .join('-')
    .toLowerCase();
  const at = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const stamp = at.toISOString().slice(0, 16).replace(/[:T]/g, '-');
  // capText, not slice: the cap must not split an astral letter or
  // leave a Hindi akshar without its matra at the boundary.
  return `${capText(words || 'b0ss-reply', 60).replace(/-+$/, '')}-${stamp}.md`;
}
