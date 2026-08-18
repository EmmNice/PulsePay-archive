/**
 * The Collection API client.
 *
 * The one place the dashboard talks to the backend. It is a thin, typed wrapper over
 * `fetch` with three deliberate properties:
 *
 *   · `credentials: "include"` on every request, because the session is an HttpOnly
 *     cookie the browser attaches — there is no token in JS to manage, which is the whole
 *     point of the cookie being HttpOnly.
 *   · It maps the backend's error envelope onto a typed `ApiError`, preserving the `code`,
 *     so the UI distinguishes "sign in again" (401) from "your session needs its second
 *     factor" (mfa_required) from "the provider outcome is not yet known" (202) — the same
 *     taxonomy the backend defined, not a flattened "something went wrong".
 *   · It NEVER treats a 202 as a failure. An indeterminate money movement is surfaced as
 *     what it is, because the backend went to great lengths to make that distinction and
 *     the dashboard must not undo it.
 *
 * The `fetch` implementation is injectable so this whole module is unit-tested without a
 * network or a browser.
 */

export interface ApiErrorBody {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
  }

  /** A 202: the operation was accepted and its outcome is not yet known. Not a failure. */
  get isPending(): boolean {
    return this.status === 202;
  }

  /** The session is missing or expired — the UI should route to sign-in. */
  get isUnauthenticated(): boolean {
    return this.status === 401;
  }

  /** The session is valid but needs its second factor completed. */
  get needsMfa(): boolean {
    return this.code === "mfa_required";
  }
}

export type FetchLike = typeof fetch;

export interface ClientOptions {
  /** e.g. "" for the same-origin dev proxy, or "https://api.collect.example". */
  readonly baseUrl: string;
  readonly fetchImpl?: FetchLike;
}

export interface RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
  readonly body?: unknown;
  /** Required by the backend on money-moving writes; the caller supplies a fresh one. */
  readonly idempotencyKey?: string;
  readonly query?: Record<string, string | number | undefined>;
  readonly signal?: AbortSignal;
}

export class CollectClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: ClientOptions) {
    // Trailing slash trimmed so path composition never produces a double slash.
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const url = this.baseUrl + path + queryString(options.query);
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.idempotencyKey) headers["x-idempotency-key"] = options.idempotencyKey;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: options.method ?? "GET",
        headers,
        // The session cookie rides on this. Without it every request is unauthenticated.
        credentials: "include",
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal,
      });
    } catch (cause) {
      // A transport failure — offline, DNS, CORS — is not an API error with a code. It is
      // reported distinctly so the UI can say "could not reach PulsePay" rather than
      // inventing a status.
      throw new ApiError(0, "network_error", "Could not reach the Collection API.", true, {
        cause: String(cause),
      });
    }

    if (response.status === 204) return undefined as T;

    const text = await response.text();
    const parsed = text.length > 0 ? safeParse(text) : undefined;
    const envelope = (parsed as { error?: ApiErrorBody } | undefined)?.error;

    /*
     * Throw on an error envelope even when `response.ok` is true.
     *
     * The load-bearing case is 202: the backend returns it for an INDETERMINATE money
     * movement, with an `{ error }` body — and `fetch` reports 202 as `ok`, so a plain
     * `!response.ok` check would let it through as a success and the UI would think the
     * operation completed. Keying on the envelope's presence catches it, and `isPending`
     * then lets the UI say "being verified" rather than "done".
     */
    if (!response.ok || envelope) {
      throw new ApiError(
        response.status,
        envelope?.code ?? "unknown",
        envelope?.message ?? `Request failed with status ${response.status}.`,
        envelope?.retryable ?? false,
        envelope?.details,
      );
    }

    return parsed as T;
  }

  get<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>(path, { ...options, method: "GET" });
  }
  post<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>(path, { ...options, method: "POST", body });
  }
  delete<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>(path, { ...options, method: "DELETE" });
  }
}

function queryString(query: RequestOptions["query"]): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A fresh idempotency key.
 *
 * The dashboard generates one per distinct create action and reuses it only when retrying
 * that same action — which is exactly what the backend's idempotency layer expects.
 */
export function newIdempotencyKey(): string {
  return `dash-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
