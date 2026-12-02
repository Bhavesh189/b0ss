import { useEffect, useState } from 'react';
import { api } from '../../services';

/*
  The signed-in user's token numbers (GET /me/usage → tokens), shared by the
  account menu meter. Refreshes when a hunt finishes or a purchase lands
  (anything can dispatch `b0ss:usage-changed`).
*/
export function useTokenUsage(enabled = true) {
  const [tokens, setTokens] = useState(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    const load = () =>
      api.auth
        .getUsage()
        .then((usage) => alive && setTokens(usage?.tokens ?? null))
        .catch(() => {});
    load();
    window.addEventListener('b0ss:usage-changed', load);
    return () => {
      alive = false;
      window.removeEventListener('b0ss:usage-changed', load);
    };
  }, [enabled]);
  return tokens;
}

export const announceUsageChanged = () => window.dispatchEvent(new Event('b0ss:usage-changed'));
