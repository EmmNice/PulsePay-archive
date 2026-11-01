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
       * ── An admin session that expires mid-session ─────────────────────────────
       *
       * `AdminProtectedRoute` asks `/api/admin/session` ONCE, on mount. Nothing re-checks
       * afterwards, so when the session lapses while the console is open the page keeps
       * rendering and every panel fails on its own, independently, with whatever wording that
       * panel happens to have.
       *
       * That is not a hypothetical. An operator spent the better part of an hour trying filter
       * combinations on the security queue, because the panel reported a failure and there was
       * nothing anywhere on the console saying "your admin session has ended". The server was
       * answering clearly the whole time — `ADMIN_2FA_REQUIRED`, "Sign in through the admin
       * console to continue" — and no single panel is the right place to act on that.
       *
       * Broadcast once, centrally, exactly as `ACCOUNT_LOCKED` already is. `AdminApp` listens
       * and sends the operator back to the login rather than leaving them on a console where
       * nothing works.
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
 * API base and the admin bearer provider both live outside this file now.
 *
 * `adminHeadersFor` comes from `@admin-headers`, which is aliased at build time: the
 * admin build resolves it to the real implementation, the customer build to a stub
 * that returns nothing. That is what keeps the admin token plumbing — the header
 * name and the sessionStorage read — out of the customer artifact rather than merely
 * out of its execution path. See vite.config.ts and lib/adminHeaders.admin.ts.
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
 *
 * Call this ONCE when the user commits to a payment — on opening the confirmation
 * sheet, not inside the submit handler. The whole guarantee rests on the key being
 * stable across retries: generating it per attempt would give every double-tap a
 * fresh key, the server would see two distinct payments, and the customer would be
 * debited twice. Generating it per payment is what makes a retry a retry.
 *
 * Conversely, a new payment must get a new key, which is why this is not derived
 * from the request contents: paying the same person the same amount twice is a
 * legitimate thing to do and must not collapse into one debit.
 */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  // Older Safari/WebView: still needs to be unguessable and collision-free per
  // user, and it is only ever compared for equality.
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

      // ── Cache & staleness ──────────────────────────────────────────────
      // 5-minute stale window: data is considered fresh for 5 min so a quick
      // tab switch never triggers a redundant refetch; beyond 5 min the next
      // focus will quietly re-fetch in the background while the old values
      // stay visible (no flash-to-zero).
      staleTime: 5 * 60 * 1000,

      // Keep cached data in memory for 30 minutes so returning from a
      // background/offline state still shows the last known values while a
      // fresh request is in-flight.
      gcTime: 30 * 60 * 1000,

      // Refetch silently when the user switches back to the tab — the
      // staleTime guard above ensures this only fires when data is actually
      // old, preventing needless requests on quick tab switches.
      refetchOnWindowFocus: true,

      // "offlineFirst": serve cached data immediately without waiting for a
      // network response.  When the connection drops, existing UI values
      // remain frozen at their last known state instead of collapsing to
      // blank/zero.  Queries will retry automatically when connectivity
      // is restored.
      networkMode: "offlineFirst" as const,

      // On reconnect, retry failed queries up to 2 times before surfacing
      // an error (prevents single transient failures from nuking the UI).
      retry: (failureCount, error: any) => {
        // Never retry auth errors — they require user action
        if (error?.status === 401 || error?.status === 403) return false;
        return failureCount < 2;
      },

      // Keep previous data visible while a background refetch is in-flight.
      // This is the core guard that prevents metric cards from flashing to 0
      // when the query transitions from "success" → "fetching".
      placeholderData: (previousData: any) => previousData,

      /*
       * ── QUIET BACKGROUND REFRESH, EVERY 15 SECONDS ──────────────────────────
       *
       * Asked for directly: the console should keep itself current without the operator doing
       * anything, and "users shouldn't know so that it won't look frustrating".
       *
       * This is the right screen for it. An operations desk is judged on noticing things — a stuck
       * withdrawal, a new case, a drift row — and until now every one of those queues only updated
       * when somebody thought to reload. A queue you have to refresh is a queue that looks empty.
       *
       * It is invisible because of the two options directly above: `placeholderData` keeps the
       * previous values on screen for the whole refetch, so tables and metric cards never blank,
       * flash to zero, or lose scroll position — the new data simply replaces the old once it lands.
       *
       * `refetchIntervalInBackground` is deliberately FALSE: a console left open on a spare monitor
       * overnight must not poll every 15 seconds until morning. Polling only runs while the tab is
       * actually visible, which is also why this does not multiply load across a room of staff who
       * all have it open behind something else.
       *
       * `staleTime: 5min` above does not fight this. The interval refetches regardless of staleness;
       * `staleTime` still suppresses the duplicate fetch that a tab-focus or a remount would fire
       * moments after one has just completed.
       *
       * Individual queries may still override this — several already set their own interval, and a
       * couple of expensive reference reads deliberately set a long `staleTime`.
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
