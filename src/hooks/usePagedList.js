import { useCallback, useEffect, useRef, useState } from 'react';

/*
  Cursor-paginated list. `loader({ cursor })` must return { items, nextCursor }.

    const files = usePagedList((page) => api.library.list({ ...page, query }), [query]);
    files.items, files.hasMore, files.loadMore(), files.reload(), files.setItems(...)
*/
export function usePagedList(loader, deps = []) {
  const [state, setState] = useState({ items: [], nextCursor: null, isLoading: true, isLoadingMore: false, error: null });
  const requestId = useRef(0);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const load = useCallback(loader, deps);

  const reload = useCallback(() => {
    const id = ++requestId.current;
    setState((current) => ({ ...current, isLoading: true, error: null }));
    load({ cursor: null })
      .then((page) => id === requestId.current && setState({ items: page.items, nextCursor: page.nextCursor, isLoading: false, isLoadingMore: false, error: null }))
      .catch((error) => id === requestId.current && setState((current) => ({ ...current, items: [], isLoading: false, error })));
  }, [load]);

  useEffect(() => {
    reload();
    return () => {
      requestId.current += 1;
    };
  }, [reload]);

  const loadMore = useCallback(() => {
    if (!state.nextCursor || state.isLoadingMore) return;
    const id = requestId.current;
    setState((current) => ({ ...current, isLoadingMore: true }));
    load({ cursor: state.nextCursor })
      .then(
        (page) =>
          id === requestId.current &&
          setState((current) => ({ ...current, items: [...current.items, ...page.items], nextCursor: page.nextCursor, isLoadingMore: false })),
      )
      .catch((error) => id === requestId.current && setState((current) => ({ ...current, isLoadingMore: false, error })));
  }, [load, state.nextCursor, state.isLoadingMore]);

  const setItems = useCallback(
    (update) => setState((current) => ({ ...current, items: typeof update === 'function' ? update(current.items) : update })),
    [],
  );

  return {
    items: state.items,
    isLoading: state.isLoading,
    isLoadingMore: state.isLoadingMore,
    error: state.error,
    hasMore: Boolean(state.nextCursor),
    loadMore,
    reload,
    setItems,
  };
}
