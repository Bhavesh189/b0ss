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

// In-page copy of the last reload stamp. sessionStorage is the guard that
// survives the reload itself, but it can be missing (blocked cookies) or
// throw on read/write (private-mode quota) — then this still stops several
// failing chunks on the same page from each firing a reload.
let lastReloadAt = null;

/**
 * Reload once to pick up the new build. Returns false (and does nothing) if
 * we already reloaded for this reason a moment ago. Never throws: this runs
 * on the error path, and a storage failure must not replace the recovery
 * with a blank screen.
 */
export function reloadForNewVersion({ storage = safeSession(), now = Date.now(), reload = () => window.location.reload() } = {}) {
  let stored = null;
  try {
    stored = Number(storage?.getItem(RELOAD_KEY));
  } catch {
    // storage unreadable: fall back to the in-page stamp below
  }
  // Only a stamp in the recent past blocks. Junk (NaN), a missing value and
  // a future stamp (clock moved backwards) must not disable recovery.
  for (const last of [stored, lastReloadAt]) {
    if (Number.isFinite(last) && last > 0 && now - last >= 0 && now - last < RELOAD_COOLDOWN_MS) return false;
  }
  lastReloadAt = now;
  try {
    storage?.setItem(RELOAD_KEY, String(now));
  } catch {
    // stamp kept in memory only; the reload still happens
  }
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
    return null; // storage blocked: the in-page stamp still guards this page
  }
}
