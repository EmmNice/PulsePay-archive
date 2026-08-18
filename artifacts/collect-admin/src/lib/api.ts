/**
 * The Admin API client.
 *
 * ONE PLACE THAT TALKS TO THE BACKEND, so the rules below hold for every request rather
 * than for the ones somebody remembered.
 *
 * THE SESSION IS A COOKIE, NOT A TOKEN IN JAVASCRIPT
 *
 * `credentials: "include"` on every request, and nothing here ever reads, stores or
 * attaches a token. The staff session cookie is HttpOnly precisely so that a script
 * injection cannot exfiltrate it — a client that copied the session into `localStorage`
 * to "make requests easier" would throw that protection away, and it is the protection
 * that matters most on a console that can see every merchant.
 *
 * There is no code here that sets an `Origin` header either. The browser sets it and
 * forbids scripts from touching it, which is exactly why the API uses it for its CSRF
 * check: a value a page could forge would be worthless as a defence.
 *
 * PERMISSIONS FROM THIS CLIENT ARE FOR RENDERING ONLY
 *
 * `/v1/admin/me` returns the signed-in staff member's permissions and the console uses
 * them to decide which navigation to draw. That is a convenience, never a control. Every
 * endpoint re-checks server-side on every request, so a console that lied about its
 * permissions — or a user who edited them in memory — gets a 403 rather than access. The
 * type below is named `renderPermissions` to keep that distinction in view at the call
 * site.
 */

/** Injected at build time by vite.config.ts. Empty in dev, where the proxy serves `/api`. */
const CONFIGURED_BASE = (import.meta.env.COLLECT_API_BASE_URL as string | undefined) ?? "";

/**
 * In development the Vite proxy forwards `/api/*` to the API, which keeps the browser on
 * one origin and means the session cookie behaves locally as it will in production.
 */
export const API_BASE = CONFIGURED_BASE === "" ? "/api" : CONFIGURED_BASE.replace(/\/+$/, "");

export interface ApiErrorBody {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
  readonly details?: Record<string, unknown>;
}

/**
 * A failed request, carrying enough for the UI to react differently to each kind.
 *
 * The status and the code are both kept because they answer different questions: 403 with
 * `mfa_required` means "finish signing in", and 403 with `authorization_error` means "your
 * role does not allow this". Showing the same message for both would send an operator
 * to ask for a permission they already have.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, body: ApiErrorBody) {
    super(body.message);
    this.name = "ApiError";
    this.status = status;
    this.code = body.code;
    this.details = body.details;
  }

  /** The session is gone or was never valid. The console must return to sign-in. */
  get isUnauthenticated(): boolean {
    return this.status === 401;
  }

  /** Signed in, but the second factor is outstanding. */
  get needsSecondFactor(): boolean {
    return this.code === "mfa_required";
  }

  /** Signed in and fully authenticated, but this role may not do this. */
  get isForbidden(): boolean {
    return this.status === 403 && !this.needsSecondFactor;
  }

  /**
   * A capability the platform cannot honestly provide yet, naming its blocker.
   *
   * Rendered distinctly from an error, because it is not one: it means an external
   * dependency is unresolved, and telling an operator "something went wrong" would send
   * them looking for a bug that does not exist.
   */
  get blockedReason(): string | null {
    if (this.status !== 501) return null;
    const blocked = this.details?.blocked;
    return typeof blocked === "string" ? blocked : "not_implemented";
  }
}

export class NetworkError extends Error {
  constructor(cause: unknown) {
    super("The admin API could not be reached.");
    this.name = "NetworkError";
    this.cause = cause;
  }
}

interface RequestOptions {
  readonly method?: "GET" | "POST" | "DELETE";
  readonly body?: unknown;
  readonly signal?: AbortSignal;
  /** Query parameters. Undefined and empty-string values are dropped, not sent blank. */
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
}

export function buildQuery(
  params: Readonly<Record<string, string | number | boolean | undefined>>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    /*
     * An empty filter is OMITTED rather than sent as `?status=`.
     *
     * The API validates query parameters with a strict schema, so a blank value is a 400
     * — and an operator who cleared a filter box would get a validation error instead of
     * the unfiltered list they asked for.
     */
    if (value === undefined || value === "") continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const url = `${API_BASE}${path}${options.query ? buildQuery(options.query) : ""}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      // The staff session cookie. Without this every request is anonymous.
      credentials: "include",
      headers: options.body === undefined ? {} : { "content-type": "application/json" },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (cause) {
    // An aborted request is the caller's own doing — a superseded search keystroke, a
    // page the operator navigated away from — and must not surface as an error banner.
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    throw new NetworkError(cause);
  }

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      /*
       * Not JSON. This is what an HTML error page from a proxy in front of the API looks
       * like, and reporting "Unexpected token <" would send an operator to debug the
       * console rather than the gateway.
       */
      throw new ApiError(response.status, {
        code: "invalid_response",
        message: `The API returned a non-JSON response (HTTP ${response.status}).`,
      });
    }
  }

  if (!response.ok) {
    const envelope = (parsed as { error?: ApiErrorBody } | undefined)?.error;
    throw new ApiError(
      response.status,
      envelope ?? { code: "unknown_error", message: `HTTP ${response.status}.` },
    );
  }

  return parsed as T;
}

export const api = {
  get: <T>(path: string, options: Omit<RequestOptions, "method" | "body"> = {}) =>
    request<T>(path, { ...options, method: "GET" }),
  post: <T>(path: string, body?: unknown, options: Omit<RequestOptions, "method" | "body"> = {}) =>
    request<T>(path, { ...options, method: "POST", body: body ?? {} }),
};

// ---------------------------------------------------------------------------
// Shapes the API returns
// ---------------------------------------------------------------------------

/** The list envelope every admin read returns. */
export interface AdminList<T> {
  readonly items: readonly T[];
  readonly hasMore: boolean;
  readonly nextCursor: number | null;
  readonly environment?: string;
  readonly note?: string;
}

/** A money figure: integer minor units and its currency, never a formatted string. */
export interface ApiMoney {
  readonly minor: number;
  readonly currency: string;
}

export type StaffRole =
  | "super_admin"
  | "operations"
  | "support"
  | "finance"
  | "technical"
  | "compliance";

export interface SessionResponse {
  readonly authenticated: boolean;
  readonly staff?: {
    readonly id: string;
    readonly email: string;
    readonly fullName: string;
    readonly role: StaffRole;
  };
  readonly mfa?: { readonly satisfied: boolean; readonly enrolled: boolean };
  /** For rendering only. Enforcement is server-side on every request. */
  readonly permissions?: readonly string[];
  readonly session?: { readonly expiresAt: string; readonly absoluteExpiresAt: string };
}
