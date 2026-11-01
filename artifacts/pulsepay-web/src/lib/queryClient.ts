import { QueryClient, QueryFunction } from "@tanstack/react-query";
import { adminHeadersFor } from "@admin-headers";
import { API_BASE } from "./apiBase";
import { hasStepUpHandler, readStepUpChallenge, requestStepUp, STEP_UP_HEADER } from "./stepUp";
import {
  hasIdentityCheckHandler,
  IDENTITY_CHALLENGE_HEADER,
  readIdentityChallenge,
  requestIdentityCheck,
} from "./identityCheck";

export { API_BASE };

/** Enriched error that carries the server's `code`, HTTP `status`, optional `waitSeconds`, and full `data` from the response body. */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly status?: number,
    public readonly waitSeconds?: number,
    public readonly data?: any,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    try {
      const json = JSON.parse(text);
      // Dispatch global event so any page can react to account lockouts
      if (json.code === "ACCOUNT_LOCKED") {
        window.dispatchEvent(
          new CustomEvent("accountLocked", {
            detail: { lockedUntil: json.lockedUntil, isManuallyLocked: json.isManuallyLocked },
          }),
        );
      }
      /*
       * `AdminProtectedRoute` checks the admin session only on mount, so an expiry mid-session is
       * broadcast here, like `ACCOUNT_LOCKED`, and `AdminApp` sends the operator back to login.
       */
      if (json.code === "ADMIN_2FA_REQUIRED" || json.code === "ADMIN_SESSION_EXPIRED") {
        window.dispatchEvent(
          new CustomEvent("adminSessionExpired", { detail: { code: json.code } }),
        );
      }
      throw new ApiError(json.message || text, json.code, res.status, json.waitSeconds, json);
    } catch (e) {
      if (e instanceof SyntaxError) {
        throw new ApiError(text, undefined, res.status);
      }
      throw e;
    }
  }
}

/*
 * `@admin-headers` is aliased at build time: the real implementation in the admin build, a stub
 * in the customer build, so admin token handling is not shipped to customers.
 * See vite.config.ts and lib/adminHeaders.admin.ts.
 */
export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
  options?: { idempotencyKey?: string },
): Promise<Response> {
  const send = (extra: Record<string, string> = {}) =>
    fetch(`${API_BASE}${url}`, {
      method,
      headers: {
        ...(data ? { "Content-Type": "application/json" } : {}),
        ...adminHeadersFor(url),
        ...(options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
        ...extra,
      },
      body: data ? JSON.stringify(data) : undefined,
      credentials: "include",
    });

  let res = await send();

  // A sensitive staff console action: confirm Staff ID + passkey/code, then retry ONCE with the grant.
  const challenge = await readStepUpChallenge(res);
  if (challenge && hasStepUpHandler()) {
    const token = await requestStepUp(challenge);
    if (!token) {
      throw new ApiError("Not confirmed, so nothing was changed.", "STEP_UP_CANCELLED", 428);
    }
    res = await send({ [STEP_UP_HEADER]: token });
  }

  // A risky customer action: the quick face check first, then the same request once more.
  const identity = await readIdentityChallenge(res);
  if (identity && (identity.status === "PASSED" || hasIdentityCheckHandler())) {
    const passed = await requestIdentityCheck(identity);
    if (!passed) {
      throw new ApiError("The face check wasn't finished, so nothing was changed.", "IDENTITY_VERIFICATION_REQUIRED", 428);
    }
    res = await send({ [IDENTITY_CHALLENGE_HEADER]: passed });
  }

  await throwIfResNotOk(res);
  return res;
}

/**
 * Mint an idempotency key for one logical money-moving action.
 * Call once when the user commits (on opening the confirmation sheet), not per attempt, so a
 * retry or double-tap reuses the key. Not derived from the request, since two identical
 * payments are legitimate.
 */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  // Older Safari/WebView fallback; the key only needs to be unguessable and is compared for equality.
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    const url = queryKey.join("/");
    const res = await fetch(`${API_BASE}${url}`, {
      credentials: "include",
      headers: adminHeadersFor(url),
    });

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      return null;
    }

    await throwIfResNotOk(res);
    return await res.json();
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),

      // Fresh for 5 minutes, so quick tab switches do not refetch.
      staleTime: 5 * 60 * 1000,

      // Keep cached data for 30 minutes so last known values show while a refetch runs.
      gcTime: 30 * 60 * 1000,

      // Refetch on tab focus; staleTime limits this to old data.
      refetchOnWindowFocus: true,

      // Serve cached data immediately; values stay at their last known state while offline.
      networkMode: "offlineFirst" as const,

      // Retry failed queries up to twice before surfacing an error.
      retry: (failureCount, error: any) => {
        // Never retry auth errors — they require user action
        if (error?.status === 401 || error?.status === 403) return false;
        return failureCount < 2;
      },

      // Keep previous data visible during a background refetch so metric cards do not flash to 0.
      placeholderData: (previousData: any) => previousData,

      /*
       * Quiet background refresh every 15 seconds so the console's queues stay current.
       * `placeholderData` keeps old values on screen during the refetch. Polling stops while the tab
       * is hidden (`refetchIntervalInBackground: false`). Individual queries may override this.
       */
      refetchInterval: 15 * 1000,
      refetchIntervalInBackground: false,
    },
    mutations: {
      retry: false,
      networkMode: "offlineFirst" as const,
    },
  },
});
