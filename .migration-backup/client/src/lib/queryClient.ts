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

// When the admin portal runs on Vercel (cross-origin to Railway), modern browsers
// (Safari/iOS, Firefox with strict tracking protection) block third-party session
// cookies even with SameSite=None. We include X-User-ID on every cross-origin
// request so the backend can resolve identity from the DB-verified OTP record
// without relying on cookie transport. Only populated if the user already completed
// the admin login + OTP flow (stored in sessionStorage / localStorage).
function getCrossOriginAdminHeaders(): Record<string, string> {
  if (!API_BASE) return {}; // same-origin (Railway/localhost) — cookies work fine
  if (typeof window === "undefined") return {};
  const uid =
    sessionStorage.getItem("adminUserId") ||
    localStorage.getItem("adminUserId") ||
    "";
  return uid ? { "X-User-ID": uid } : {};
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<Response> {
  const res = await fetch(`${API_BASE}${url}`, {
    method,
    headers: {
      ...(data ? { "Content-Type": "application/json" } : {}),
      ...getCrossOriginAdminHeaders(),
    },
    body: data ? JSON.stringify(data) : undefined,
    credentials: "include",
  });

  await throwIfResNotOk(res);
  return res;
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    const res = await fetch(`${API_BASE}${queryKey.join("/")}`, {
      credentials: "include",
      headers: getCrossOriginAdminHeaders(),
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
