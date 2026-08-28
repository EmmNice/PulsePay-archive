import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { PERSISTENT_STORAGE_KEYS } from "@/lib/storageKeys";
// @ts-ignore
type User = Record<string, any>;

async function fetchUser(): Promise<User | null> {
  const response = await apiRequest("GET", "/api/auth/user").catch(() => null);
  if (!response) return null;

  // Treat both 401 and 403 as unauthenticated (suspension or session invalid)
  if (response.status === 401 || response.status === 403) {
    return null;
  }

  if (!response.ok) {
    throw new Error(`${response.status}: ${response.statusText}`);
  }

  return response.json();
}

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

export function useAuth() {
  const queryClient = useQueryClient();
  const { data: user, isLoading, error } = useQuery<User | null>({
    queryKey: ["/api/auth/user"],
    queryFn: fetchUser,
    retry: false,
    staleTime: 1000 * 60 * 5,
  });

  if (error) {
    console.error("Auth fetch error:", error);
  }

  const logoutMutation = useMutation({
    mutationFn: localLogout,
    onSuccess: () => {
      queryClient.setQueryData(["/api/auth/user"], null);
      queryClient.clear();
      purgeClientSession();
      // replace() removes this URL from history — back-button cannot return to protected pages
      window.location.replace("/login");
    },
    onError: () => {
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
    isAuthenticated: !!user,
    logout: logoutMutation.mutate,
    isLoggingOut: logoutMutation.isPending,
  };
}
