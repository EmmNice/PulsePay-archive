/**
 * Swerv (Swervpay) HTTP client — authentication, transport, and error mapping.
 *
 * This is the ONLY module in PulsePay that speaks HTTP to Swerv. `SwervAdapter`
 * calls it; nothing else should. That boundary is the point of the architecture
 * requirement: Swerv-specific URLs, headers, token handling and error shapes stop
 * here, and everything above sees `IPaymentProvider` DTOs and `PaymentError`s.
 *
 * ## Authentication model
 *
 * Swerv uses OAuth 2.0 client credentials with an unusual first leg:
 *
 *   POST /auth
 *     Authorization: Basic base64("<businessId>:<secretKey>")
 *   → { access_token, token: { issued_at, expires_at, type } }
 *
 * Every other endpoint takes `Authorization: Bearer <access_token>`.
 *
 * Three things about that make the token handling below non-trivial:
 *
 * 1. **`expires_at` is nullable in the spec.** A client that trusts it blindly
 *    will either treat the token as immortal (and start failing with 401s that
 *    look like credential problems) or re-authenticate on every single call. So
 *    there is a conservative fallback TTL, and a hard cap on any value the
 *    provider does send.
 * 2. **Token refresh must be single-flight.** Card issuance, a webhook handler
 *    and a reconciler can all discover an expired token in the same tick. Without
 *    coordination that is N concurrent `POST /auth` calls, which providers
 *    rate-limit. `refreshInFlight` collapses them into one.
 * 3. **A 401 mid-request is recoverable exactly once.** If the token expired
 *    earlier than we calculated, the right response is to discard it, get a fresh
 *    one and retry the original call — once. Retrying repeatedly on 401 turns a
 *    genuinely wrong secret key into an infinite loop against the provider.
 *
 * ## What is deliberately never logged
 *
 * The secret key, the business id, the access token, request bodies for card
 * creation, and every response body. `GET /cards/{id}` returns a PAN and a CVV in
 * the same object as the card's status, so there is no safe way to log "just the
 * response" — the rule is therefore no response bodies at all, and errors carry
 * only the provider's `message` plus its `values` map.
 */

import { paymentConfig } from "../../config/PaymentConfig.js";
import {
  AuthenticationError,
  NotFoundError,
  PaymentError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
  DuplicateTransactionError,
  InsufficientFundsError,
  PaymentFailedError,
} from "../../types/errors.js";
import type { SwervErrorBody, SwervTokenResponse } from "./types.js";

const PROVIDER = "swerv";

/**
 * Token lifetime, used when Swerv returns `expires_at: null`.
 *
 * **One hour, confirmed directly by Swerv (2026-08-31).** The spec types
 * `token.expires_at` as nullable, so this is not a guess about an unknown — it is
 * the documented-by-the-provider figure, applied when the field is absent.
 *
 * The refresh margin below still applies, so a token is replaced before it dies,
 * and the 401 retry path still covers a lifetime shorter than advertised.
 */
const FALLBACK_TOKEN_TTL_MS = 60 * 60 * 1000;

/**
 * Never hold a token for longer than this, even if Swerv says we may.
 *
 * Equal to the confirmed one-hour lifetime: a provider bug or clock skew that
 * produced a far-future `expires_at` would otherwise pin a dead token in memory
 * for the lifetime of the process.
 */
const MAX_TOKEN_TTL_MS = 60 * 60 * 1000;

/**
 * Refresh this long before the token is due to expire.
 *
 * Covers clock skew between us and Swerv plus the round-trip of the call the
 * token is about to be used for.
 */
const REFRESH_MARGIN_MS = 60 * 1000;

/** A failed Swerv call, with the provider's own answer preserved. */
export class SwervApiError extends Error {
  readonly status: number;
  readonly operation: string;
  /** Provider `values` map, JSON-stringified and truncated. Never contains card data. */
  readonly detail?: string;

  constructor(args: { message: string; status: number; operation: string; detail?: string }) {
    super(args.message);
    this.name = "SwervApiError";
    this.status = args.status;
    this.operation = args.operation;
    this.detail = args.detail;
  }
}

interface CachedToken {
  accessToken: string;
  /** Epoch ms after which this token must not be used. */
  expiresAtMs: number;
}

interface RequestOptions {
  /** Query string parameters. Undefined values are dropped. */
  query?: Record<string, string | number | undefined>;
  /** Overrides the default per-request timeout. */
  timeoutMs?: number;
  /**
   * Set for `POST /auth` only — suppresses the Bearer header and the 401 retry,
   * because that call authenticates with Basic and a 401 from it is terminal.
   */
  skipAuth?: boolean;
  /** Internal: marks the single permitted post-401 retry. */
  isRetry?: boolean;
}

export class SwervClient {
  private token: CachedToken | null = null;
  private refreshInFlight: Promise<CachedToken> | null = null;

  /** Base URL including the `/api/v1` prefix. */
  get baseUrl(): string {
    return paymentConfig.swerv.baseUrl;
  }

  get businessId(): string {
    return paymentConfig.swerv.businessId;
  }

  /** True when both credentials are present. */
  get configured(): boolean {
    return paymentConfig.swerv.enabled;
  }

  /**
   * Discard any cached token.
   *
   * Exposed for tests and for the diagnostics endpoint, which must be able to
   * prove a fresh authentication rather than reporting a cached success.
   */
  resetToken(): void {
    this.token = null;
    this.refreshInFlight = null;
  }

  /** Token state for diagnostics. Never returns the token itself. */
  describeToken(): { cached: boolean; expiresInMs: number | null } {
    if (!this.token) return { cached: false, expiresInMs: null };
    return { cached: true, expiresInMs: Math.max(0, this.token.expiresAtMs - Date.now()) };
  }

  // ── Authentication ─────────────────────────────────────────────────────────

  /**
   * Return a valid access token, authenticating or refreshing if needed.
   *
   * Concurrent callers that arrive while a refresh is in flight await the same
   * promise rather than starting their own.
   */
  private async getAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.token && this.token.expiresAtMs - REFRESH_MARGIN_MS > now) {
      return this.token.accessToken;
    }

    if (this.refreshInFlight) {
      const shared = await this.refreshInFlight;
      return shared.accessToken;
    }

    this.refreshInFlight = this.authenticate()
      .then((tok) => {
        this.token = tok;
        return tok;
      })
      .finally(() => {
        this.refreshInFlight = null;
      });

    const fresh = await this.refreshInFlight;
    return fresh.accessToken;
  }

  /** `POST /auth` with HTTP Basic credentials. */
  private async authenticate(): Promise<CachedToken> {
    const { businessId, secretKey } = paymentConfig.swerv;
    if (!businessId || !secretKey) {
      throw new AuthenticationError(
        PROVIDER,
        "SWERV_BUSINESS_ID and SWERV_SECRET_KEY must both be set — refusing to call Swerv unauthenticated",
      );
    }

    const basic = Buffer.from(`${businessId}:${secretKey}`, "utf8").toString("base64");

    const body = await this.rawRequest<SwervTokenResponse>("POST", "/auth", undefined, {
      skipAuth: true,
      headers: { Authorization: `Basic ${basic}` },
    });

    const accessToken = body?.access_token;
    if (!accessToken || typeof accessToken !== "string") {
      // Do not include `body` — it is the auth response and may carry the token
      // in an unexpected field.
      throw new AuthenticationError(
        PROVIDER,
        "Swerv POST /auth returned no access_token — cannot authenticate subsequent calls",
      );
    }

    return { accessToken, expiresAtMs: this.resolveExpiry(body) };
  }

  /**
   * Work out when a token dies.
   *
   * `expires_at` is documented as nullable and as a Unix timestamp. Both a
   * missing value and an implausible one (already past, or beyond the cap) fall
   * back to the conservative TTL rather than being trusted.
   */
  private resolveExpiry(body: SwervTokenResponse): number {
    const now = Date.now();
    const fallback = now + FALLBACK_TOKEN_TTL_MS;

    const raw = body?.token?.expires_at;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;

    // Accept seconds (the documented unit) and tolerate milliseconds, since a
    // provider sending ms would otherwise look like a date in 1970.
    const asMs = raw > 1e12 ? raw : raw * 1000;
    if (asMs <= now) return fallback;
    return Math.min(asMs, now + MAX_TOKEN_TTL_MS);
  }

  // ── Transport ──────────────────────────────────────────────────────────────

  /**
   * Perform an authenticated request against Swerv.
   *
   * Throws `SwervApiError` for provider-reported failures and `PaymentError`
   * subclasses for transport failures. `toPaymentError` converts the former.
   */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: RequestOptions = {},
  ): Promise<T> {
    if (!this.configured) {
      throw new AuthenticationError(
        PROVIDER,
        "Swerv is not configured (SWERV_BUSINESS_ID / SWERV_SECRET_KEY missing)",
      );
    }

    const headers: Record<string, string> = {};
    if (!opts.skipAuth) {
      headers.Authorization = `Bearer ${await this.getAccessToken()}`;
    }

    try {
      return await this.rawRequest<T>(method, path, body, { ...opts, headers });
    } catch (err) {
      // A 401 means the token we just used is not acceptable. Discard it and try
      // once more with a fresh one — but only once, and never for /auth itself.
      const isAuthFailure = err instanceof SwervApiError && err.status === 401;
      if (isAuthFailure && !opts.skipAuth && !opts.isRetry) {
        console.warn(
          `[Swerv] 401 on ${method} ${path} — discarding cached token and retrying once`,
        );
        this.resetToken();
        return await this.request<T>(method, path, body, { ...opts, isRetry: true });
      }
      throw err;
    }
  }

  /** The bare fetch, with timeout, JSON handling and error normalisation. */
  private async rawRequest<T>(
    method: string,
    path: string,
    body: unknown,
    opts: RequestOptions & { headers?: Record<string, string> },
  ): Promise<T> {
    const url = this.buildUrl(path, opts.query);
    const operation = `${method} ${path}`;
    const timeoutMs = opts.timeoutMs ?? paymentConfig.swerv.requestTimeoutMs;

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(opts.headers ?? {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // Distinguish a timeout from a connection failure: the first is retryable
      // with backoff, the second usually means the host or network is wrong.
      const name = err instanceof Error ? err.name : "";
      const message = err instanceof Error ? err.message : String(err);
      if (name === "TimeoutError" || name === "AbortError" || /abort|timeout/i.test(message)) {
        throw new TimeoutError(
          PROVIDER,
          `${operation} exceeded ${timeoutMs}ms — outcome unknown`,
          err,
        );
      }
      throw new ProviderUnavailableError(PROVIDER, `${operation} could not reach Swerv: ${message}`, err);
    }

    const text = await res.text();

    // 204 and empty 200s are legitimate for the success-message endpoints.
    if (!text) {
      if (res.ok) return undefined as T;
      throw new SwervApiError({
        message: `Swerv ${operation} failed with ${res.status} and an empty body`,
        status: res.status,
        operation,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Truncate hard and note the content type: an HTML error page from a proxy
      // is the usual cause and the first 200 characters identify it.
      throw new SwervApiError({
        message: `Swerv ${operation} returned a non-JSON response (${res.status})`,
        status: res.status,
        operation,
        detail: text.slice(0, 200),
      });
    }

    if (!res.ok) {
      const errBody = (parsed ?? {}) as SwervErrorBody;
      const detail =
        errBody.values && Object.keys(errBody.values).length > 0
          ? JSON.stringify(errBody.values).slice(0, 400)
          : undefined;
      throw new SwervApiError({
        message: errBody.message || `Swerv ${operation} failed with ${res.status}`,
        status: res.status,
        operation,
        detail,
      });
    }

    return parsed as T;
  }

  private buildUrl(path: string, query?: RequestOptions["query"]): string {
    const base = this.baseUrl.replace(/\/+$/, "");
    const url = new URL(`${base}${path.startsWith("/") ? path : `/${path}`}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    return url.toString();
  }
}

/**
 * Convert a `SwervApiError` into PulsePay's unified error hierarchy.
 *
 * HTTP status is used in preference to string matching on the message. The
 * generic `classifyProviderError` in `types/errors.ts` works by scanning message
 * text, which is a reasonable last resort but misclassifies here: Swerv's 403 for
 * an unverified customer contains neither "auth" nor "validation", and its 400 for
 * an unsupported currency/issuer pairing would be read as a generic outage and
 * retried. Retrying a card *creation* that was rejected on contract grounds is
 * how you end up with duplicate cards and duplicate issuance fees.
 *
 * Non-`SwervApiError` values are returned unchanged when they are already
 * `PaymentError`s (the transport layer throws those directly), and wrapped
 * otherwise.
 */
export function toPaymentError(err: unknown, operation: string): PaymentError {
  if (err instanceof PaymentError) return err;

  if (err instanceof SwervApiError) {
    const withDetail = err.detail ? `${err.message} (${err.detail})` : err.message;

    switch (err.status) {
      case 400:
      case 422:
        return new ValidationError(PROVIDER, `${operation}: ${withDetail}`, err);
      case 401:
        return new AuthenticationError(PROVIDER, `${operation}: ${withDetail}`, err);
      case 403:
        // Swerv returns 403 both for a key lacking permission and for a customer
        // who has not cleared KYC. Neither is retryable and both need an operator
        // to look, so AuthenticationError is the honest classification.
        return new AuthenticationError(PROVIDER, `${operation}: ${withDetail}`, err);
      case 404:
        return new NotFoundError(PROVIDER, `${operation}: ${withDetail}`, err);
      case 409:
        return new DuplicateTransactionError(PROVIDER, `${operation}: ${withDetail}`, err);
      case 402:
        return new InsufficientFundsError(PROVIDER, `${operation}: ${withDetail}`, err);
      case 429:
        return new ProviderUnavailableError(
          PROVIDER,
          `${operation}: rate limited by Swerv — ${withDetail}`,
          err,
        );
      default:
        if (err.status >= 500) {
          /*
           * ── Swerv answers BAD CREDENTIALS with a 500 ──────────────────────
           *
           * Verified against both hosts: an unauthenticated `POST /api/v1/auth` returns
           *
           *     HTTP/2 500
           *     {"message":"failed to authenticate"}
           *
           * An authentication failure is a 401 everywhere else in this codebase, and treating this
           * one as a 5xx meant the single most likely setup mistake — a wrong `SWERV_BUSINESS_ID` or
           * `SWERV_SECRET_KEY` — was classified as `ProviderUnavailableError`. That is retryable, so
           * the client backed off and retried, and the operator was told Swerv was DOWN.
           *
           * They would then wait for a provider outage that was never happening, while the actual
           * fix was two environment variables. This integration has already lost an afternoon to
           * exactly that shape of misdiagnosis with a different provider.
           *
           * Matched on the message because the status code carries no information here. Deliberately
           * narrow: only a 5xx that SAYS it is an authentication problem is reclassified, so a
           * genuine outage still reads as an outage and stays retryable.
           */
          if (/failed to authenticate|unauthorized|invalid (credentials|business|secret)/i.test(withDetail)) {
            return new AuthenticationError(
              PROVIDER,
              `${operation}: ${withDetail} — Swerv reports this as HTTP ${err.status}, but it is a ` +
                `credential failure, not an outage. Check SWERV_BUSINESS_ID and SWERV_SECRET_KEY, ` +
                `and that they match the environment in SWERV_BASE_URL.`,
              err,
            );
          }
          return new ProviderUnavailableError(PROVIDER, `${operation}: ${withDetail}`, err);
        }
        // An unexpected 4xx is a refusal, not an outage. Do not mark it retryable.
        return new PaymentFailedError(PROVIDER, `${operation}: ${withDetail}`, err);
    }
  }

  const message = err instanceof Error ? err.message : String(err);
  return new ProviderUnavailableError(PROVIDER, `${operation} failed: ${message}`, err);
}

/** Process-wide singleton. Adapters must not construct their own. */
export const swervClient = new SwervClient();
