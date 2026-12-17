/*
  What hunt titles show as, everywhere a title is displayed (chat header,
  sidebar, palette, Library, War Room).

  A hunt aimed at B0SS itself often gets titled with the page it was
  started from — "hackwithai.xyz/chat/<id>" or the full URL. Titles must
  show just the site, "hackwithai.xyz", never a path or link after it
  (Bhavesh, 2026-12-17: hard-refreshed, still showing — so this now covers
  every display surface and any own-domain path, not only /chat).
  Other titles pass through untouched.
*/
const OWN_LINK = /\b(?:https?:\/\/)?(?:www\.)?hackwithai\.xyz(?:\/[^\s)\]}>"']*)?(?:\?[^\s)\]}>"']*)?/gi;

export function displayChatTitle(title) {
  if (typeof title !== 'string') return title;
  return title.replace(OWN_LINK, (match) => {
    // Keep sentence punctuation that was never part of the link.
    const trailing = match.match(/[.,;:!?]+$/)?.[0] ?? '';
    return `hackwithai.xyz${trailing}`;
  });
}
