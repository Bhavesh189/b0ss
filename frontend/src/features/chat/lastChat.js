/*
  Reopening B0SS brings you back to the hunt you had open, not a blank New Hunt.
  - Every hunt you open is remembered (localStorage, this browser only).
  - The first time "/" loads in a new browser session we jump to that hunt.
    After that, "/" (New Hunt) stays a new hunt for the rest of the session.
  - If the remembered hunt was deleted, it's forgotten and you land on Home.
  Storage is passed in so the logic can be unit-tested without a browser.
*/
const LAST_KEY = 'b0ss.lastChatId';
const RESTORED_KEY = 'b0ss.lastChatRestored';
const safe = (fn, fallback = null) => {
  try {
    return fn();
  } catch {
    return fallback; // private mode / storage disabled: just don't restore
  }
};

export function rememberChat(chatId, store = globalThis.localStorage) {
  if (chatId) safe(() => store.setItem(LAST_KEY, chatId));
}

export function forgetChat(chatId, store = globalThis.localStorage) {
  safe(() => {
    if (!chatId || store.getItem(LAST_KEY) === chatId) store.removeItem(LAST_KEY);
  });
}

/** The hunt to reopen on this load of "/", or null. Only once per browser session. */
export function chatToRestore(store = globalThis.localStorage, session = globalThis.sessionStorage) {
  return safe(() => {
    if (session.getItem(RESTORED_KEY)) return null;
    session.setItem(RESTORED_KEY, '1');
    const id = store.getItem(LAST_KEY);
    return id && /^[\w-]{4,80}$/.test(id) ? id : null;
  });
}

/** Any route other than "/" counts as the session's start, so we never jump later. */
export function markSessionStarted(session = globalThis.sessionStorage) {
  safe(() => session.setItem(RESTORED_KEY, '1'));
}
