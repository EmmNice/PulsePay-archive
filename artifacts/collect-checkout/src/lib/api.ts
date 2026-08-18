/**
 * The checkout API client.
 *
 * READ-ONLY BY CONSTRUCTION, and that is the point of this file.
 *
 *   The checkout surface must never be able to move money — a payer refreshing the page, or a
 *   redirect landing back on it, must not nudge a payment forward. The backend guarantees that
 *   (the route is a GET and `succeeded` comes only from a provider-verified inflow), and this
 *   client makes the same guarantee on the client side: it exposes exactly one method, `get`,
 *   and the underlying `fetch` call hard-codes `method: "GET"`. There is no `post`, no `put`,
 *   no `delete` to reach for, so a future page cannot casually add a mutation. A test asserts
 *   the shape of the exported surface.
 *
 *   It also sends NO credentials. `credentials: "omit"` is deliberate: a payer holds no
 *   session, the payment id is the capability, and omitting credentials means a merchant's
 *   dashboard cookie can never be attached to a checkout request even if the two ever shared a
 *   registrable domain.
 */

export interface ApiErrorBody {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ApiError";
  }

  /** The checkout id is unknown — a mistyped or expired link. */
  get isNotFound(): boolean {
    return this.status === 404;
  }

  /** Could not reach the API at all, as opposed to the API answering with an error. */
  get isNetwork(): boolean {
    return this.code === "network_error";
  }
}

export type FetchLike = typeof fetch;

export interface CheckoutClientOptions {
  readonly baseUrl: string;
  readonly fetchImpl?: FetchLike;
}

export class CheckoutClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: CheckoutClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** The ONLY request this app can make. */
  async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.baseUrl + path, {
        // Hard-coded, not a parameter. See the note at the top of this file.
        method: "GET",
        headers: { accept: "application/json" },
        // A payer has no session; never attach one.
        credentials: "omit",
        signal,
      });
    } catch (cause) {
      throw new ApiError(0, "network_error", "We could not reach PulsePay.", true);
    }

    const text = await response.text();
    const parsed = text.length > 0 ? safeParse(text) : undefined;
    const envelope = (parsed as { error?: ApiErrorBody } | undefined)?.error;

    // Throw on an error envelope even when the status is 2xx — the backend uses 202 with an
    // `{ error }` body for an indeterminate outcome, and `response.ok` is true for that.
    if (!response.ok || envelope) {
      throw new ApiError(
        response.status,
        envelope?.code ?? "unknown",
        envelope?.message ?? "Something went wrong loading this payment.",
        envelope?.retryable ?? false,
      );
    }

    return parsed as T;
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The API origin, injected at build time.
 *
 * Empty in development, where Vite proxies `/api` to the backend so the checkout and the API
 * are same-origin.
 */
const BASE_URL = (import.meta.env.COLLECT_API_BASE_URL as string | undefined) ?? "";

export const client = new CheckoutClient({ baseUrl: BASE_URL || "/api" });
