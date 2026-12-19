import { useCallback, useEffect, useRef, useState } from 'react';
import { createPagedListController } from './pagedList.js';

/*
  Cursor-paginated list. `loader({ cursor })` must return { items, nextCursor }.

    const files = usePagedList((page) => api.library.list({ ...page, query }), [query]);
    files.items, files.hasMore, files.loadMore(), files.reload(), files.setItems(...)

  All race/shape handling lives in pagedList.js: one request in flight,
  loadMore never double-fires or appends a stale cursor's page onto a
  reload, loading flags always clear, malformed pages land in `error`.
*/
export function usePagedList(loader, deps = []) {
  const [state, setState] = useState({ items: [], nextCursor: null, isLoading: true, isLoadingMore: false, error: null });
  const controllerRef = useRef(null);
  if (!controllerRef.current) {
    controllerRef.current = createPagedListController(setState);
  }
  const controller = controllerRef.current;

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const load = useCallback(loader, deps);

  useEffect(() => {
    controller.start(load);
    return () => controller.dispose();
  }, [controller, load]);

  const reload = useCallback(() => controller.reload(), [controller]);
  const loadMore = useCallback(() => controller.loadMore(), [controller]);
  const setItems = useCallback((update) => controller.setItems(update), [controller]);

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
