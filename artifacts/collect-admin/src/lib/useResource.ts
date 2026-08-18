/**
 * Data fetching for the console.
 *
 * Small on purpose — no cache, no revalidation, no query library. An operations console
 * reads live figures during an incident, and a cache that served a two-minute-old
 * settlement total would be actively harmful: the whole reason someone is on this screen
 * is that they do not trust their last look at it.
 *
 * WHAT THIS DOES CAREFULLY
 *
 *   · Distinguishes the FOUR outcomes a UI must render differently: loading, forbidden,
 *     blocked-on-a-dependency, and failed. Collapsing them into `error` is how a console
 *     ends up telling an operator "something went wrong" when the real answer was "your
 *     role cannot see this" or "no reconciliation has ever run".
 *   · Aborts a superseded request, so a fast typist's earlier search cannot land after
 *     their later one and repaint stale rows.
 *   · Never sets state after unmount, which in React 19 strict mode otherwise produces
 *     one spurious render per mount and hides real ordering bugs.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, NetworkError, api } from "./api.js";

export type ResourceState<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: T }
  /** The signed-in role may not read this. A denial, not a failure. */
  | { readonly status: "forbidden"; readonly message: string }
  /** An external dependency is unresolved. Names the blocker so it can be looked up. */
  | { readonly status: "blocked"; readonly blocker: string; readonly message: string }
  | { readonly status: "failed"; readonly message: string; readonly retryable: boolean };

export interface Resource<T> {
  readonly state: ResourceState<T>;
  readonly reload: () => void;
}

/**
 * Turn a thrown error into the state a screen renders.
 *
 * Exported so it can be tested directly: the four-way distinction it makes is the reason
 * this console can say "your role cannot see this" instead of "something went wrong", and
 * a regression here would be invisible in a rendering test.
 */
export function classifyResourceError(error: unknown): ResourceState<never> {
  if (error instanceof ApiError) {
    if (error.isForbidden) return { status: "forbidden", message: error.message };
    const blocker = error.blockedReason;
    if (blocker) return { status: "blocked", blocker, message: error.message };
    return { status: "failed", message: error.message, retryable: error.status >= 500 };
  }
  if (error instanceof NetworkError) {
    return {
      status: "failed",
      message: "The admin API could not be reached. Check the connection and retry.",
      retryable: true,
    };
  }
  return { status: "failed", message: "An unexpected error occurred.", retryable: true };
}

/**
 * Fetch one endpoint.
 *
 * `query` is serialised into the dependency key rather than passed by reference, because a
 * caller building `{ status }` inline creates a new object every render — and a reference
 * dependency would refetch forever.
 */
export function useResource<T>(
  path: string | null,
  query: Readonly<Record<string, string | number | boolean | undefined>> = {},
): Resource<T> {
  const [state, setState] = useState<ResourceState<T>>({ status: "loading" });
  const [nonce, setNonce] = useState(0);
  const queryKey = JSON.stringify(query);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (path === null) return;

    const controller = new AbortController();
    setState({ status: "loading" });

    void (async () => {
      try {
        const data = await api.get<T>(path, {
          query: JSON.parse(queryKey) as Record<string, string>,
          signal: controller.signal,
        });
        if (mounted.current && !controller.signal.aborted) setState({ status: "ready", data });
      } catch (error) {
        // An abort is this hook superseding itself, never something to show a user.
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (mounted.current) setState(classifyResourceError(error) as ResourceState<T>);
      }
    })();

    return () => controller.abort();
  }, [path, queryKey, nonce]);

  const reload = useCallback(() => setNonce((value) => value + 1), []);

  return { state, reload };
}

export type MutationState =
  | { readonly status: "idle" }
  | { readonly status: "running" }
  | { readonly status: "failed"; readonly message: string; readonly blocker: string | null };

/**
 * Run a privileged action.
 *
 * Kept separate from `useResource` because a write has different requirements: it is never
 * automatic, it must not be retried by the framework, and its failure belongs beside the
 * button rather than replacing the page. A generic hook doing both would make one of the
 * two wrong.
 */
export function useMutation(): {
  readonly state: MutationState;
  readonly run: <T>(path: string, body?: unknown) => Promise<T | null>;
  readonly reset: () => void;
} {
  const [state, setState] = useState<MutationState>({ status: "idle" });

  const run = useCallback(async <T,>(path: string, body?: unknown): Promise<T | null> => {
    setState({ status: "running" });
    try {
      const result = await api.post<T>(path, body);
      setState({ status: "idle" });
      return result;
    } catch (error) {
      if (error instanceof ApiError) {
        setState({
          status: "failed",
          message: error.message,
          // A 501 here means the backend refused because a dependency is unresolved —
          // an operator needs the blocker id, not a generic failure.
          blocker: error.blockedReason,
        });
      } else if (error instanceof NetworkError) {
        setState({
          status: "failed",
          message: "The admin API could not be reached. The action was not performed.",
          blocker: null,
        });
      } else {
        setState({ status: "failed", message: "An unexpected error occurred.", blocker: null });
      }
      return null;
    }
  }, []);

  const reset = useCallback(() => setState({ status: "idle" }), []);

  return { state, run, reset };
}
