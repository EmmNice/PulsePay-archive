import { useCallback, useEffect, useRef, useState } from 'react';

export interface ManualRefresh {
  refreshing: boolean;
  onRefresh: () => void;
}

export function useManualRefresh(...refetch: Array<() => Promise<unknown>>): ManualRefresh {
  const [refreshing, setRefreshing] = useState(false);

  const latest = useRef(refetch);
  latest.current = refetch;

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void Promise.allSettled(latest.current.map((fn) => fn())).then(() => {
      if (mounted.current) setRefreshing(false);
    });
  }, []);

  return { refreshing, onRefresh };
}
