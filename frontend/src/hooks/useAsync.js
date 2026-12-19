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
  // Which loader produced the current data. A reload of the SAME loader
  // keeps showing its data if the refresh fails (a transient poll error
  // must not blank a panel); data from a PREVIOUS loader (deps changed,
  // e.g. another hunt) is never shown for the new one.
  const dataOwner = useRef(null);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const load = useCallback(loader, deps);

  const run = useCallback(() => {
    const id = ++requestId.current;
    const sameLoader = dataOwner.current === load;
    setState((current) => ({
      data: sameLoader ? current.data : null,
      isLoading: true,
      error: null,
    }));

    // Return the run's promise so pollers (pollWhenVisible) can tell a
    // run is in flight and not overlap it. A loader that throws before
    // returning a promise, or returns a plain value, lands in the same
    // then/catch below instead of escaping run() and leaving isLoading
    // stuck true forever.
    let result;
    try {
      result = load();
    } catch (error) {
      result = Promise.reject(error);
    }
    return Promise.resolve(result)
      .then((data) => {
        if (id !== requestId.current) return;
        dataOwner.current = load;
        setState({ data, isLoading: false, error: null });
      })
      .catch((error) => {
        if (id !== requestId.current) return;
        setState((current) => ({
          data: dataOwner.current === load ? current.data : null,
          isLoading: false,
          error,
        }));
      });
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
