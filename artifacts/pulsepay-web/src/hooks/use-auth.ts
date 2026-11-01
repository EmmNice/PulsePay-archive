import { useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { announceAuthTransition, onForeignAuthTransition } from "@/lib/authEpoch";
import { apiRequest, ApiError } from "@/lib/queryClient";
import { PERSISTENT_STORAGE_KEYS } from "@/lib/storageKeys";
// @ts-ignore
type User = Record<string, any>;

/**
 * Thrown when we could not find out whether the customer is signed in.
 * Distinct from "not signed in", which is a `null` user. See `fetchUser`.
 */
export class SessionCheckFailedError extends Error {
  readonly sessionCheckFailed = true;
  constructor(cause: string) {
    super(`Could not reach the session endpoint: ${cause}`);
    this.name = "SessionCheckFailedError";
  }
}

export function isSessionCheckFailure(error: unknown): boolean {
  return !!error && (error as any).sessionCheckFailed === true;
}

/**
 * The signed-in customer, `null` if there is definitively nobody, or a throw if we could
 * not find out.
 *
 * 401 and 403 are the server answering and mean `null`. A 5xx or transport failure throws
 * `SessionCheckFailedError`, so a deploy or bad connection does not show the login form.
 * Mirrors `sessionCheckFailed` in the mobile `context/AuthContext.tsx`.
 */
async function fetchUser(): Promise<User | null> {
  let response: Response;
  try {
    response = await apiRequest("GET", "/api/auth/user");
  } catch (e: unknown) {
    /*
     * `apiRequest` throws `ApiError` (with `status`) for non-2xx responses as well as for transport
     * failures, so read the status off the error. Misreading a 401 here would block the login form.
     */
    const status = e instanceof ApiError ? e.status : undefined;
    if (status === 401 || status === 403) return null;
    // Any other status (e.g. a 500) or a transport fault means we could not ask.
    throw new SessionCheckFailedError(
      e instanceof Error ? e.message : "network error",
    );
  }

  // Unreachable while `apiRequest` throws on non-2xx; kept in case that helper changes.
  if (response.status === 401 || response.status === 403) {
    return null;
  }

  if (!response.ok) {
    // The server failed to answer. Not an answer of "no".
    throw new SessionCheckFailedError(`${response.status}: ${response.statusText}`);
  }

  return response.json();
}

/** `fetchUser`, exported for tests only. Components use `useAuth`. */
export const fetchUserForTest = fetchUser;

// Keys that survive logout so the device is recognised on next login; clearing them forces OTP.
// Shared with the admin console's sign-out.
const PERSISTENT_KEYS = PERSISTENT_STORAGE_KEYS;

function purgeClientSession() {
  try {
    Object.keys(localStorage)
      .filter(k => !PERSISTENT_KEYS.includes(k))
      .forEach(k => localStorage.removeItem(k));
  } catch (_) {}
  try { sessionStorage.clear(); } catch (_) {}
}

async function localLogout(): Promise<void> {
  await apiRequest("POST", "/api/auth/logout");
}

/**
 * Where signing out should land, in whichever app this bundle is.
 * The admin console is a separate origin with no `/login` route, so `/admin` paths go to
 * `/admin-login`. Decided from the path so neither bundle needs configuring.
 */
function signInPathForThisApp(): string {
  return window.location.pathname.startsWith("/admin") ? "/admin-login" : "/login";
}

export function useAuth() {
  const queryClient = useQueryClient();

  useEffect(
    () =>
      onForeignAuthTransition(() => {
        queryClient.clear();
        purgeClientSession();
        window.location.replace(signInPathForThisApp());
      }),
    [queryClient],
  );
  const { data: user, isLoading, error, refetch } = useQuery<User | null>({
    queryKey: ["/api/auth/user"],
    queryFn: fetchUser,
    retry: false,
    staleTime: 1000 * 60 * 5,
  });

  if (error) {
    console.error("Auth fetch error:", error);
  }

  /*
   * True only when we could not ask and have no cached answer. react-query keeps the last good
   * data on a failed refetch, so a signed-in customer stays signed in.
   */
  const sessionCheckFailed = isSessionCheckFailure(error) && !user;

  const logoutMutation = useMutation({
    mutationFn: localLogout,
    onSuccess: () => {
      announceAuthTransition();
      queryClient.setQueryData(["/api/auth/user"], null);
      queryClient.clear();
      purgeClientSession();
      // replace() removes this URL from history so Back cannot return to protected pages
      window.location.replace(signInPathForThisApp());
    },
    onError: () => {
      announceAuthTransition();
      /*
       * Clear the cache on failure too, so balances and transactions are not left in memory.
       * `/api/logout` is a server redirect that may not replace this document.
       */
      queryClient.setQueryData(["/api/auth/user"], null);
      queryClient.clear();
      purgeClientSession();
      // Fallback: server-side OIDC logout
      window.location.replace("/api/logout");
    }
  });

  return {
    user,
    isLoading,
    // False when `sessionCheckFailed`: an unknown session is not treated as signed in.
    isAuthenticated: !!user,
    /** We could not determine the session. The caller should offer a retry, not a login form. */
    sessionCheckFailed,
    retrySessionCheck: refetch,
    logout: logoutMutation.mutate,
    isLoggingOut: logoutMutation.isPending,
  };
}
