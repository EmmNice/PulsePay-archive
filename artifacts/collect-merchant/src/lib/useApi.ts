import { useCallback, useEffect, useState } from "react";
import { ApiError } from "./api.js";

export type QueryState<T> =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: ApiError }
  | { readonly status: "ready"; readonly data: T };

/**
 * A minimal data-fetching hook.
 *
 * Deliberately not a full query library. It gives a component three honest states —
 * loading, error, ready — and a `reload`. The point is that a component can NEVER render a
 * fabricated value while data is loading or after an error: there is no `data` to read
 * until the state is `ready`. An empty result is `ready` with empty data, which the UI
 * shows as an honest empty state, not a zero it made up.
 *
 * A 401 is re-thrown to the caller's error state like any other; the app shell watches for
 * it and routes to sign-in, so an expired session does not silently show stale data.
 */
export function useApi<T>(fetcher: () => Promise<T>, deps: readonly unknown[]): QueryState<T> & {
  readonly reload: () => void;
} {
  const [state, setState] = useState<QueryState<T>>({ status: "loading" });
  const [nonce, setNonce] = useState(0);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(fetcher, deps);

  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    run()
      .then((data) => {
        if (live) setState({ status: "ready", data });
      })
      .catch((error: unknown) => {
        if (!live) return;
        setState({
          status: "error",
          error:
            error instanceof ApiError
              ? error
              : new ApiError(0, "unknown", "Something went wrong.", false),
        });
      });
    return () => {
      live = false;
    };
  }, [run, nonce]);

  return { ...state, reload: () => setNonce((n) => n + 1) };
}
