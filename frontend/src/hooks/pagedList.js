/*
  Cursor-paginated list controller (framework-free so it can be tested
  directly; usePagedList is the React wrapper).

  Invariants the old inline hook broke:
  - loadMore() twice before a re-render both passed the isLoadingMore
    state check and fetched the same cursor twice, appending duplicates.
  - loadMore() during a reload captured the reload's request id, so the
    old cursor's page could append onto the fresh first page.
  - reload() during loadMore, then failing, left isLoadingMore true
    forever; a loader throwing synchronously (or returning a malformed
    page) left isLoading stuck and crashed on page.items.
  - Items from a previous loader (query/platform changed) stayed visible
    under the new one, and a transient same-loader refresh failure
    blanked the list.

  Here one request is in flight at a time (reload supersedes loadMore,
  loadMore during anything is dropped), every settle path clears its
  loading flag, pages are shape-checked before they touch state, and a
  nextCursor that makes no progress ends paging instead of looping.

  Local mutations (live chat_created/chat_deleted, an upload, a delete)
  that land while a request is in flight are also replayed onto the
  page when it arrives: the fetch may have started before the mutation
  happened on the server, so replacing/appending blindly would drop a
  just-created chat or resurrect a just-deleted one.
*/

const MAX_CURSOR_LENGTH = 8192;
// Live events (chat_running flips) can fire for as long as a slow fetch
// hangs; the replay queue must not grow with them. Past the cap the
// oldest queued mutation is dropped — visible items already carry it,
// only the landing page may miss that one replay.
const MAX_PENDING_MUTATIONS = 200;

function normalizePage(page) {
  if (!page || typeof page !== 'object' || !Array.isArray(page.items)) {
    throw new TypeError('Invalid page response');
  }
  let nextCursor = null;
  if (typeof page.nextCursor === 'string' && page.nextCursor && page.nextCursor.length <= MAX_CURSOR_LENGTH) {
    nextCursor = page.nextCursor;
  } else if (typeof page.nextCursor === 'number' && Number.isFinite(page.nextCursor)) {
    nextCursor = String(page.nextCursor);
  }
  return { items: page.items, nextCursor };
}

export function createPagedListController(onChange = () => {}) {
  let state = { items: [], nextCursor: null, isLoading: true, isLoadingMore: false, error: null };
  let loader = null;
  // Which loader produced the current items. A same-loader refresh keeps
  // showing them (and keeps them on a transient failure); a new loader's
  // list starts empty rather than showing the previous query's rows.
  let owner = null;
  let generation = 0;
  let inFlight = null; // 'reload' | 'more' | null
  let inFlightPromise = null;
  // Functional setItems updates applied while a request is in flight, in
  // order. They are already reflected in the visible items; replaying
  // them onto the arriving page keeps them from being overwritten by a
  // fetch that started before they happened. Cleared when a page lands
  // (replayed), when the current request fails (visible items, mutations
  // included, are kept as-is), on a loader change, and on dispose. A
  // superseded request leaves them queued for whatever lands next.
  let pendingMutations = [];

  const emit = () => onChange({ ...state, items: [...state.items] });

  function applyMutations(items) {
    if (!pendingMutations.length) return items;
    const mutations = pendingMutations;
    pendingMutations = [];
    let result = items;
    for (const mutate of mutations) {
      try {
        const next = mutate([...result]);
        if (Array.isArray(next)) result = next;
      } catch {
        // One bad replay must not lose the page or the other mutations.
      }
    }
    // A replayed prepend can duplicate a row the fetched page already
    // contains (the server saw the create before answering). Keep the
    // first copy — the replayed, newest one. Rows without an id are
    // never deduped.
    const seen = new Set();
    return result.filter((item) => {
      const id = item && typeof item === 'object' ? item.id : undefined;
      if (id === undefined || id === null) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  const callLoader = (cursor) => {
    try {
      return Promise.resolve(loader({ cursor }));
    } catch (error) {
      return Promise.reject(error);
    }
  };

  function reload() {
    if (!loader) return Promise.resolve();
    const id = ++generation;
    const currentLoader = loader;
    const sameOwner = owner === currentLoader;
    inFlight = 'reload';
    state = {
      items: sameOwner ? state.items : [],
      nextCursor: sameOwner ? state.nextCursor : null,
      isLoading: true,
      isLoadingMore: false,
      error: null,
    };
    emit();
    inFlightPromise = callLoader(null)
      .then((rawPage) => {
        if (id !== generation) return;
        const page = normalizePage(rawPage);
        owner = currentLoader;
        state = { items: applyMutations(page.items), nextCursor: page.nextCursor, isLoading: false, isLoadingMore: false, error: null };
        emit();
      })
      .catch((error) => {
        if (id !== generation) return;
        state = {
          // Same loader: visible items already carry the mutations.
          // New loader: its list was blanked, so replay mutations made
          // during this load onto empty instead of wiping them too.
          items: owner === currentLoader
            ? (pendingMutations = [], state.items)
            : applyMutations([]),
          nextCursor: owner === currentLoader ? state.nextCursor : null,
          isLoading: false,
          isLoadingMore: false,
          error,
        };
        emit();
      })
      .finally(() => {
        if (id === generation) {
          inFlight = null;
          inFlightPromise = null;
        }
      });
    return inFlightPromise;
  }

  function loadMore() {
    if (!loader || !state.nextCursor) return Promise.resolve();
    // One request at a time: a double click joins the page fetch; a click
    // during a reload is dropped outright (resolving at once, not when
    // the reload settles) instead of fetching a stale cursor.
    if (inFlight === 'more') return inFlightPromise || Promise.resolve();
    if (inFlight) return Promise.resolve();
    const id = generation;
    const cursor = state.nextCursor;
    // Snapshot before any in-flight mutation: those replay onto
    // base+page once, instead of double-applying on current items.
    const baseItems = state.items;
    inFlight = 'more';
    state = { ...state, isLoadingMore: true, error: null };
    emit();
    inFlightPromise = callLoader(cursor)
      .then((rawPage) => {
        if (id !== generation) return;
        const page = normalizePage(rawPage);
        state = {
          ...state,
          items: applyMutations([...baseItems, ...page.items]),
          // A cursor that does not advance would refetch this page on
          // every click forever; treat it as the end of the list.
          nextCursor: page.nextCursor === cursor ? null : page.nextCursor,
          isLoadingMore: false,
          error: null,
        };
        emit();
      })
      .catch((error) => {
        if (id !== generation) return;
        // Items and cursor survive so the same page can be retried.
        pendingMutations = []; // visible items already carry them
        state = { ...state, isLoadingMore: false, error };
        emit();
      })
      .finally(() => {
        if (id === generation) {
          inFlight = null;
          inFlightPromise = null;
        }
      });
    return inFlightPromise;
  }

  return {
    getState: () => ({ ...state, items: [...state.items] }),
    start(nextLoader) {
      // Mutations queued under the old query/platform must not replay
      // onto the new loader's list.
      if (nextLoader !== loader) pendingMutations = [];
      loader = nextLoader;
      return reload();
    },
    reload,
    loadMore,
    setItems(update) {
      const items = typeof update === 'function' ? update([...state.items]) : update;
      if (!Array.isArray(items)) return;
      // Queue functional updates for replay onto the in-flight page.
      // An absolute array is a snapshot of the current (stale) list, so
      // replaying it would erase the fresh page; it applies now only.
      if (typeof update === 'function' && inFlight) {
        pendingMutations.push(update);
        if (pendingMutations.length > MAX_PENDING_MUTATIONS) pendingMutations.shift();
      }
      state = { ...state, items };
      emit();
    },
    dispose() {
      pendingMutations = [];
      generation += 1;
      inFlight = null;
      inFlightPromise = null;
    },
  };
}
