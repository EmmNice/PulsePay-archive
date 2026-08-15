import { QueryClient, QueryFunction } from "@tanstack/react-query";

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
      throw new ApiError(json.message || text, json.code, res.status, json.waitSeconds, json);
    } catch (e) {
      if (e instanceof SyntaxError) {
        throw new ApiError(text, undefined, res.status);
      }
      throw e;
    }
  }
}

// API routing:
// - When VITE_API_BASE_URL is set (Vercel env var) → use it directly
// - When running on Railway (pulsepay.com.ng) or localhost → relative URLs (same origin)
// - When running on Vercel (admin.pulsepay.com.ng / *.vercel.app) → call Railway backend
const _envBase = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/$/, "");
const _hostname = typeof window !== "undefined" ? window.location.hostname : "";

// Hosts where the API and frontend share the same origin — use relative URLs
const _isSameOriginBackend =
  _hostname === "localhost" ||
  _hostname === "127.0.0.1" ||
  _hostname === "pulsepay.com.ng" ||
  _hostname === "www.pulsepay.com.ng" ||
  _hostname.endsWith(".railway.app") ||
  _hostname.endsWith(".up.railway.app") ||
  _hostname.endsWith(".replit.dev") ||
  _hostname.endsWith(".picard.replit.dev");

// Vercel-hosted admin portal → always call Railway backend explicitly
export const API_BASE = _envBase || (_isSameOriginBackend ? "" : "https://pulsepay.com.ng");

// When on Vercel (cross-origin to Railway), Safari/iOS block the third-party
// session cookie. Send the signed admin token issued by /api/admin/otp/verify so
// the backend can authenticate the request without cookie transport.
//
// X-User-ID is still sent because the pre-OTP login endpoints use it to look up
// which admin is signing in — but it is NO LONGER accepted as authentication for
// any admin data endpoint. Only X-Admin-Token is, and it is an HMAC the server
// signed, not a guessable identifier.
function getCrossOriginAdminHeaders(): Record<string, string> {
  if (!API_BASE) return {};
  if (typeof window === "undefined") return {};
  const headers: Record<string, string> = {};
  /*
   * Only the signed bearer token. The `X-User-ID` header this also sent is not a
   * credential — the backend stopped accepting it as identity (see admin-token.ts)
   * and sending it just published the admin's user id on every request.
   *
   * sessionStorage only: the localStorage fallback kept an 8-hour admin bearer
   * token across browser restarts, long after the console was closed.
   */
  const token = sessionStorage.getItem("adminToken") || "";
  if (token) headers["X-Admin-Token"] = token;
  return headers;
}

/**
 * Whether a URL is an admin API path, and therefore the only kind of request the
 * admin bearer token may be attached to.
 *
 * `getCrossOriginAdminHeaders()` was called unconditionally by every request helper
 * in this file, so on the admin deployment the 8-hour admin bearer token was sent to
 * `/api/auth/user`, `/api/transfers/internal` — everything. A credential that only
 * four admin routes can use was being published to roughly three hundred consumer
 * endpoints, any one of which logs its headers, proxies them, or hands them to a
 * third party on the way.
 *
 * Scoping it to `/api/admin/` costs nothing: those four routes are the only ones that
 * read it.
 */
function isAdminApiUrl(url: string): boolean {
  // Accept a relative path or an absolute URL against the configured API base.
  const path = url.startsWith("http") ? url.replace(/^https?:\/\/[^/]+/, "") : url;
  return path.startsWith("/api/admin/") || path === "/api/admin";
}

/** Admin headers, but only for admin URLs. */
function adminHeadersFor(url: string): Record<string, string> {
  return isAdminApiUrl(url) ? getCrossOriginAdminHeaders() : {};
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
  options?: { idempotencyKey?: string },
): Promise<Response> {
  const res = await fetch(`${API_BASE}${url}`, {
    method,
    headers: {
      ...(data ? { "Content-Type": "application/json" } : {}),
      ...adminHeadersFor(url),
      ...(options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
    credentials: "include",
  });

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
    },
    mutations: {
      retry: false,
      networkMode: "offlineFirst" as const,
    },
  },
});
