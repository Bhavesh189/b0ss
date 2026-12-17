/*
  What the chat header shows as the hunt title.

  A hunt aimed at B0SS itself often gets titled with the page it was
  started from — "hackwithai.xyz/chat/<id>" or the full URL. The header
  must show just the site, "hackwithai.xyz", never a /chat path or link
  (Bhavesh, 2026-12-17). Other titles pass through untouched.
*/
const OWN_CHAT_LINK = /\b(?:https?:\/\/)?(?:www\.)?hackwithai\.xyz\/chat(?:\/[^\s]*)?/gi;

export function displayChatTitle(title) {
  if (typeof title !== 'string') return title;
  return title.replace(OWN_CHAT_LINK, 'hackwithai.xyz');
}
