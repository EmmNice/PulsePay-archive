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

// When the frontend is hosted on Vercel and the backend is on Railway,
// set VITE_API_BASE_URL to the Railway backend URL (e.g. https://pulsepay.com.ng).
// Leave it unset when frontend and backend are on the same host.
const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/$/, "");

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<Response> {
  const res = await fetch(`${API_BASE}${url}`, {
    method,
    headers: data ? { "Content-Type": "application/json" } : {},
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
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});
