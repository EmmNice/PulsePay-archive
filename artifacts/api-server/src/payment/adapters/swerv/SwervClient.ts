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

const FALLBACK_TOKEN_TTL_MS = 60 * 60 * 1000;

const MAX_TOKEN_TTL_MS = 60 * 60 * 1000;

const REFRESH_MARGIN_MS = 60 * 1000;

export class SwervApiError extends Error {
  readonly status: number;
  readonly operation: string;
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
  expiresAtMs: number;
}

interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  timeoutMs?: number;
  skipAuth?: boolean;
  isRetry?: boolean;
}

export class SwervClient {
  private token: CachedToken | null = null;
  private refreshInFlight: Promise<CachedToken> | null = null;

  get baseUrl(): string {
    return paymentConfig.swerv.baseUrl;
  }

  get businessId(): string {
    return paymentConfig.swerv.businessId;
  }

  get configured(): boolean {
    return paymentConfig.swerv.enabled;
  }

  resetToken(): void {
    this.token = null;
    this.refreshInFlight = null;
  }

  describeToken(): { cached: boolean; expiresInMs: number | null } {
    if (!this.token) return { cached: false, expiresInMs: null };
    return { cached: true, expiresInMs: Math.max(0, this.token.expiresAtMs - Date.now()) };
  }

  /** Non-mutating credential proof used before reopening a definitive historical auth failure. */
  async verifyAuthentication(): Promise<void> {
    // Recovery requires evidence from the current credentials, not a token left in memory after a
    // business endpoint rejected it. Force a fresh POST /auth exchange and only then refresh cache.
    const fresh = await this.authenticate();
    this.token = fresh;
  }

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
      throw new AuthenticationError(
        PROVIDER,
        "Swerv POST /auth returned no access_token — cannot authenticate subsequent calls",
      );
    }

    return { accessToken, expiresAtMs: this.resolveExpiry(body) };
  }

  private resolveExpiry(body: SwervTokenResponse): number {
    const now = Date.now();
    const fallback = now + FALLBACK_TOKEN_TTL_MS;

    const raw = body?.token?.expires_at;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;

    const asMs = raw > 1e12 ? raw : raw * 1000;
    if (asMs <= now) return fallback;
    return Math.min(asMs, now + MAX_TOKEN_TTL_MS);
  }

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
        return new PaymentFailedError(PROVIDER, `${operation}: ${withDetail}`, err);
    }
  }

  const message = err instanceof Error ? err.message : String(err);
  return new ProviderUnavailableError(PROVIDER, `${operation} failed: ${message}`, err);
}

export const swervClient = new SwervClient();
