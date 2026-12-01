import { useEffect, useState } from 'react';

/*
  Loads data from an async function and tracks loading/error state.
  Usage: const { data, isLoading, error } = useAsync(getGoals);
*/
export function useAsync(loader) {
  const [state, setState] = useState({ data: null, isLoading: true, error: null });

  useEffect(() => {
    let isActive = true;

    loader()
      .then((data) => isActive && setState({ data, isLoading: false, error: null }))
      .catch((error) => isActive && setState({ data: null, isLoading: false, error }));

    return () => {
      isActive = false;
    };
  }, [loader]);

  return state;
}
