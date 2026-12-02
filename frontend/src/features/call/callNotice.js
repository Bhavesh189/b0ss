import { useEffect, useState } from 'react';

/*
  A one-line note shown above the composer after a call ends by itself,
  e.g. "Call ended (no activity)". In memory only; clears itself.
*/
const NOTICE_MS = 12000;
let current = null;
const listeners = new Set();

export function setCallNotice(text) {
  current = { text, at: Date.now() };
  listeners.forEach((listener) => listener(current));
}

export function useCallNotice() {
  const [notice, setNotice] = useState(current && Date.now() - current.at < NOTICE_MS ? current : null);
  useEffect(() => {
    listeners.add(setNotice);
    return () => listeners.delete(setNotice);
  }, []);
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), Math.max(0, NOTICE_MS - (Date.now() - notice.at)));
    return () => clearTimeout(timer);
  }, [notice]);
  return notice?.text ?? null;
}
