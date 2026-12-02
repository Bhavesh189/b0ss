/*
  Stale-chunk recovery.

  Every deploy to GitHub Pages replaces /assets with new hashed files, so a
  tab that was open before the deploy still points at chunks that no longer
  exist. The first time it lazy-loads one (Search / Ctrl+K, Settings, Armory…)
  the import fails with "Failed to fetch dynamically imported module", and
  without this the whole app went blank.

  Fix: when a chunk fails to load, reload the page once so the tab picks up
  the new build. A timestamp in sessionStorage stops reload loops if the
  failure is something else (e.g. the network is down).
*/

const RELOAD_KEY = 'b0ss.chunkReloadAt';
const RELOAD_COOLDOWN_MS = 15_000;

const CHUNK_ERROR =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Loading chunk [\w-]+ failed|ChunkLoadError/i;

/** True for the errors browsers raise when a lazy chunk cannot be fetched. */
export function isChunkLoadError(error) {
  if (!error) return false;
  return CHUNK_ERROR.test(`${error.name ?? ''} ${error.message ?? error}`);
}

/**
 * Reload once to pick up the new build. Returns false (and does nothing) if
 * we already reloaded for this reason a moment ago.
 */
export function reloadForNewVersion({ storage = safeSession(), now = Date.now(), reload = () => window.location.reload() } = {}) {
  const last = storage?.getItem(RELOAD_KEY);
  if (last !== null && last !== undefined && now - Number(last) < RELOAD_COOLDOWN_MS) return false;
  storage?.setItem(RELOAD_KEY, String(now));
  reload();
  return true;
}

/**
 * Wraps a dynamic import: retry once (covers a network blip), then reload the
 * page for a stale chunk. While the reload happens the promise never settles,
 * so React keeps showing the Suspense fallback instead of an error.
 */
export function importWithRecovery(factory, deps = {}) {
  return factory()
    .catch(() => factory())
    .catch((error) => {
      if (isChunkLoadError(error) && reloadForNewVersion(deps)) return new Promise(() => {});
      throw error;
    });
}

function safeSession() {
  try {
    return window.sessionStorage;
  } catch {
    return null; // storage blocked: reloadForNewVersion still works, just without the loop guard
  }
}
