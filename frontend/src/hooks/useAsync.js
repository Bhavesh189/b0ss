import { useCallback, useEffect, useRef, useState } from 'react';

/*
  Loads data from an async function and tracks loading / error state.

    const goals = useAsync(() => api.goals.list(), []);
    goals.data, goals.isLoading, goals.error, goals.reload(), goals.setData(...)

  Re-runs whenever `deps` change. Stale responses are ignored.
*/
export function useAsync(loader, deps = []) {
  const [state, setState] = useState({ data: null, isLoading: true, error: null });
  const requestId = useRef(0);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const load = useCallback(loader, deps);

  const run = useCallback(() => {
    const id = ++requestId.current;
    setState((current) => ({ ...current, isLoading: true, error: null }));

    load()
      .then((data) => id === requestId.current && setState({ data, isLoading: false, error: null }))
      .catch((error) => id === requestId.current && setState({ data: null, isLoading: false, error }));
  }, [load]);

  useEffect(() => {
    run();
    return () => {
      requestId.current += 1;
    };
  }, [run]);

  const setData = useCallback(
    (update) =>
      setState((current) => ({
        ...current,
        data: typeof update === 'function' ? update(current.data) : update,
      })),
    [],
  );

  return { ...state, reload: run, setData };
}
