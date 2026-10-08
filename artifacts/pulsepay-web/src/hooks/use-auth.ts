import { useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { announceAuthTransition, onForeignAuthTransition } from "@/lib/authEpoch";
import { apiRequest, ApiError } from "@/lib/queryClient";
import { PERSISTENT_STORAGE_KEYS } from "@/lib/storageKeys";
// @ts-ignore
type User = Record<string, any>;

/**
 * Thrown when we could not find out whether the customer is signed in.
 *
 * Distinct from "they are not signed in", which is a `null` user. See `fetchUser`.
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
 * ## Why the third case exists
 *
 * This used to be `.catch(() => null)`. Every failure — a dropped connection, a 502 while
 * the server was redeploying, DNS — became indistinguishable from "you are not signed in",
 * and `ProtectedRoute` sent the customer to the login form. Someone opening the app during
 * a deploy was told, in effect, that their session had ended. It had not; we simply had not
 * managed to ask.
 *
 * The mobile client already draws this distinction and it is the reason it does not flash a
 * login screen on a bad connection — see `sessionCheckFailed` in `context/AuthContext.tsx`.
 * This brings web into line.
 *
 * 401 and 403 remain a definitive `null`: those are the server answering. A 5xx is the
 * server failing to answer, which is not the same thing and must not be treated as one.
 */
async function fetchUser(): Promise<User | null> {
  let response: Response;
  try {
    response = await apiRequest("GET", "/api/auth/user");
  } catch (e: unknown) {
    /*
     * `apiRequest` throws for BOTH a transport failure and a non-2xx response — it ends in
     * `throwIfResNotOk`, which raises an `ApiError` carrying the status. So the status has to
     * be read off the error, not inferred from the fact that one was thrown.
     *
     * Getting this wrong is not a subtle bug: treating a thrown 401 as "could not ask" would
     * show every signed-out visitor "Can't reach PulsePay" and never send anyone to the login
     * form. `ApiError.status` is the discriminator, and it is why this reads the property
     * rather than parsing the message.
     */
    const status = e instanceof ApiError ? e.status : undefined;
    if (status === 401 || status === 403) return null;
    /*
     * Any other ApiError status is also the server answering — a 500 from the session
     * endpoint means the server is unwell, which is exactly the "could not ask" case.
     * A non-ApiError is a transport fault, likewise.
     */
    throw new SessionCheckFailedError(
      e instanceof Error ? e.message : "network error",
    );
  }

  /*
   * Retained as a belt-and-braces branch even though `apiRequest` throws before reaching it.
   * If that helper is ever changed to return non-2xx responses instead of throwing, the
   * safe reading of a 401 must already be here rather than have to be remembered.
   */
  if (response.status === 401 || response.status === 403) {
    return null;
  }

  if (!response.ok) {
    // The server failed to answer. Not an answer of "no".
    throw new SessionCheckFailedError(`${response.status}: ${response.statusText}`);
  }

  return response.json();
}

/**
 * `fetchUser`, exported under a deliberately awkward name so it is only ever used by tests.
 *
 * The three-way decision it makes — signed out, signed in, could not tell — is otherwise
 * reachable only through a React hook, and it is the part of this file most worth testing
 * directly: an earlier version read the status out of the error message, which `ApiError`
 * does not populate, and would have made the login form unreachable while typechecking
 * cleanly and passing every source-level assertion.
 *
 * Not part of the app's API. Components use `useAuth`.
 */
export const fetchUserForTest = fetchUser;

// Keys that must survive logout so the device is recognized on next login.
// Clearing these forces a new device UUID → triggers OTP screen every time.
// Shared with the admin console's own sign-out, so the two lists cannot drift.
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
 * ─────────────────────────────────────────────────────────────────────────────
 * This was a hardcoded `/login`, and the admin console is a SEPARATE ORIGIN with its own router:
 * `/`, `/admin-login`, `/admin/accept-invite`, `/admin`, and Not Found for everything else. Its own
 * comment says it plainly — "There is no customer app on this origin to fall through to."
 *
 * So an administrator who signed out was redirected to `/login`, which does not exist there, and got
 * a 404 page. Not merely ugly: the 404 offers "Go to Dashboard" and "Back to Home", neither of which
 * is the admin sign-in, so the way back in is a URL you have to already know. Somebody signing out at
 * the end of a shift would reasonably conclude the console was broken.
 *
 * Decided from the current path rather than a build flag, so it is correct in both bundles without
 * either of them having to be configured — and so it cannot drift if the alias setup changes.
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
   * True only when we could not ask AND have no answer cached.
   *
   * The `!user` half matters: react-query keeps the last successful data on a failed
   * refetch, so a customer already signed in whose background refresh fails is not in
   * doubt — they stay signed in, and this stays false. It reports genuine ignorance,
   * which is almost always a cold start on a bad connection or mid-deploy.
   */
  const sessionCheckFailed = isSessionCheckFailure(error) && !user;

  const logoutMutation = useMutation({
    mutationFn: localLogout,
    onSuccess: () => {
      announceAuthTransition();
      queryClient.setQueryData(["/api/auth/user"], null);
      queryClient.clear();
      purgeClientSession();
      // replace() removes this URL from history — back-button cannot return to protected pages
      window.location.replace(signInPathForThisApp());
    },
    onError: () => {
      announceAuthTransition();
      /*
       * Clear the cache on the FAILURE path too.
       *
       * This purged the stored session but left every cached query in place. A logout that
       * failed server-side therefore ended with the customer signed out and their balance,
       * transactions and account number still in memory — and `/api/logout` is a
       * server-side redirect that may or may not replace this document. Whether the next
       * customer saw them came down to whether the browser happened to reload.
       *
       * Signing out must dispose of the data whether or not the server agreed to it.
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
    /*
     * Deliberately NOT true when `sessionCheckFailed`. Not knowing is not permission — a
     * client that optimistically assumed a session would render the dashboard and then have
     * every request on it refused.
     */
    isAuthenticated: !!user,
    /** We could not determine the session. The caller should offer a retry, not a login form. */
    sessionCheckFailed,
    retrySessionCheck: refetch,
    logout: logoutMutation.mutate,
    isLoggingOut: logoutMutation.isPending,
  };
}
