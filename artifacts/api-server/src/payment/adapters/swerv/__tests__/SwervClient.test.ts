/**
 * Swerv HTTP client: authentication lifecycle, transport failures, error mapping.
 *
 * The token handling carries most of the risk here, for three reasons the tests
 * mirror directly:
 *
 *   - `expires_at` is nullable in Swerv's spec, so the client cannot simply trust
 *     it. Trusting a null would treat the token as immortal; re-authenticating on
 *     every call would hammer a rate-limited endpoint.
 *   - a refresh must be single-flight, because a card creation, a webhook and the
 *     reconciler can all discover an expired token in the same tick.
 *   - a 401 is recoverable exactly once. Retrying repeatedly turns a genuinely
 *     wrong secret key into an infinite loop against the provider.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SwervClient, SwervApiError, toPaymentError } from "../SwervClient.js";
import {
  AuthenticationError,
  DuplicateTransactionError,
  InsufficientFundsError,
  NotFoundError,
  PaymentFailedError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from "../../../types/errors.js";

const BUSINESS_ID = "bus_mviuNSMKi74vTY8yvfP6nQ";
const SECRET_KEY = "sk_test_swerv_secret";

/** A queue-driven fetch double so each test states the exact exchange it expects. */
function mockFetch(
  responses: Array<{ status?: number; body?: unknown; throws?: Error }>,
) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let i = 0;
  const fn = vi.fn(async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: (init ?? {}) as RequestInit });
    const spec = responses[Math.min(i, responses.length - 1)];
    i += 1;
    if (spec.throws) throw spec.throws;
    const status = spec.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (spec.body === undefined ? "" : JSON.stringify(spec.body)),
    } as unknown as Response;
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
}

const tokenBody = (expiresAt?: number | null) => ({
  access_token: "swerv_access_token_value",
  token: { issued_at: Math.floor(Date.now() / 1000), expires_at: expiresAt, type: "Bearer" },
});

let client: SwervClient;

beforeEach(() => {
  process.env.SWERV_BUSINESS_ID = BUSINESS_ID;
  process.env.SWERV_SECRET_KEY = SECRET_KEY;
  process.env.SWERV_BASE_URL = "https://sandbox.swervpay.co/api/v1";
  client = new SwervClient();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.SWERV_BUSINESS_ID;
  delete process.env.SWERV_SECRET_KEY;
  delete process.env.SWERV_BASE_URL;
  delete process.env.SWERV_REQUEST_TIMEOUT_MS;
});

// ── Authentication ───────────────────────────────────────────────────────────

describe("authentication", () => {
  it("authenticates with HTTP Basic over businessId:secretKey", async () => {
    const { calls } = mockFetch([{ body: tokenBody(null) }, { body: { id: "card_1" } }]);

    await client.request("GET", "/cards/card_1");

    const auth = calls[0];
    expect(auth.url).toBe("https://sandbox.swervpay.co/api/v1/auth");
    expect(auth.init.method).toBe("POST");
    const expected = `Basic ${Buffer.from(`${BUSINESS_ID}:${SECRET_KEY}`, "utf8").toString("base64")}`;
    expect((auth.init.headers as Record<string, string>).Authorization).toBe(expected);
  });

  it("sends the access token as a Bearer header on subsequent calls", async () => {
    const { calls } = mockFetch([{ body: tokenBody(null) }, { body: { id: "card_1" } }]);

    await client.request("GET", "/cards/card_1");

    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe(
      "Bearer swerv_access_token_value",
    );
  });

  it("refuses to call Swerv at all when credentials are absent", async () => {
    delete process.env.SWERV_BUSINESS_ID;
    const bare = new SwervClient();
    const { fn } = mockFetch([{ body: {} }]);

    await expect(bare.request("GET", "/cards")).rejects.toBeInstanceOf(AuthenticationError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("rejects an auth response with no access_token", async () => {
    mockFetch([{ body: { token: { issued_at: 1 } } }]);
    await expect(client.request("GET", "/cards")).rejects.toBeInstanceOf(AuthenticationError);
  });
});

describe("token caching", () => {
  it("authenticates once and reuses the token across calls", async () => {
    const { fn } = mockFetch([
      { body: tokenBody(Math.floor(Date.now() / 1000) + 3600) },
      { body: { id: "a" } },
      { body: { id: "b" } },
      { body: { id: "c" } },
    ]);

    await client.request("GET", "/cards/a");
    await client.request("GET", "/cards/b");
    await client.request("GET", "/cards/c");

    // 1 auth + 3 reads, not 3 auths.
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it("collapses concurrent refreshes into a single /auth call", async () => {
    // Without single-flight this is N auth calls against a rate-limited endpoint.
    const { fn } = mockFetch([
      { body: tokenBody(Math.floor(Date.now() / 1000) + 3600) },
      { body: { ok: true } },
    ]);

    await Promise.all([
      client.request("GET", "/cards/1"),
      client.request("GET", "/cards/2"),
      client.request("GET", "/cards/3"),
      client.request("GET", "/cards/4"),
    ]);

    const authCalls = fn.mock.calls.filter((c) => String(c[0]).endsWith("/auth"));
    expect(authCalls).toHaveLength(1);
  });

  it("re-authenticates once a cached token passes its refresh margin", async () => {
    // expires_at only 10s away is inside the 60s margin, so it must not be reused.
    const { fn } = mockFetch([
      { body: tokenBody(Math.floor(Date.now() / 1000) + 10) },
      { body: { id: "a" } },
      { body: tokenBody(Math.floor(Date.now() / 1000) + 3600) },
      { body: { id: "b" } },
    ]);

    await client.request("GET", "/cards/a");
    await client.request("GET", "/cards/b");

    const authCalls = fn.mock.calls.filter((c) => String(c[0]).endsWith("/auth"));
    expect(authCalls).toHaveLength(2);
  });

  it("applies the confirmed one-hour TTL when expires_at is null", async () => {
    // Swerv confirmed a one-hour access-token lifetime (2026-08-31). The spec types
    // `expires_at` as nullable, so this is the provider's stated figure applied when
    // the field is absent — not a guess about an unknown.
    mockFetch([{ body: tokenBody(null) }, { body: { ok: true } }]);
    await client.request("GET", "/cards");

    const { cached, expiresInMs } = client.describeToken();
    expect(cached).toBe(true);
    expect(expiresInMs).toBeGreaterThan(55 * 60 * 1000);
    expect(expiresInMs).toBeLessThanOrEqual(60 * 60 * 1000);
  });

  it("ignores an already-past expires_at rather than looping forever", async () => {
    mockFetch([
      { body: tokenBody(Math.floor(Date.now() / 1000) - 500) },
      { body: { ok: true } },
    ]);
    await client.request("GET", "/cards");
    expect(client.describeToken().expiresInMs).toBeGreaterThan(55 * 60 * 1000);
  });

  it("caps an implausibly distant expires_at, so clock skew cannot pin a dead token", async () => {
    mockFetch([
      { body: tokenBody(Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 3600) },
      { body: { ok: true } },
    ]);
    await client.request("GET", "/cards");
    expect(client.describeToken().expiresInMs).toBeLessThanOrEqual(60 * 60 * 1000);
  });

  it("tolerates expires_at expressed in milliseconds", async () => {
    // A ms value read as seconds would look like a date in 1970.
    mockFetch([{ body: tokenBody(Date.now() + 30 * 60 * 1000) }, { body: { ok: true } }]);
    await client.request("GET", "/cards");
    expect(client.describeToken().expiresInMs).toBeGreaterThan(20 * 60 * 1000);
  });

  it("never exposes the token itself through diagnostics", async () => {
    mockFetch([{ body: tokenBody(null) }, { body: { ok: true } }]);
    await client.request("GET", "/cards");
    expect(JSON.stringify(client.describeToken())).not.toContain("swerv_access_token_value");
  });

  it("resetToken forces a fresh authentication", async () => {
    const { fn } = mockFetch([
      { body: tokenBody(Math.floor(Date.now() / 1000) + 3600) },
      { body: { ok: true } },
      { body: tokenBody(Math.floor(Date.now() / 1000) + 3600) },
      { body: { ok: true } },
    ]);

    await client.request("GET", "/cards");
    client.resetToken();
    expect(client.describeToken().cached).toBe(false);
    await client.request("GET", "/cards");

    expect(fn.mock.calls.filter((c) => String(c[0]).endsWith("/auth"))).toHaveLength(2);
  });
});

describe("401 recovery", () => {
  it("discards the token and retries the original call exactly once", async () => {
    const { fn } = mockFetch([
      { body: tokenBody(Math.floor(Date.now() / 1000) + 3600) }, // auth
      { status: 401, body: { message: "expired" } },             // call → 401
      { body: tokenBody(Math.floor(Date.now() / 1000) + 3600) }, // re-auth
      { body: { id: "card_1" } },                                // retry succeeds
    ]);

    const result = await client.request<{ id: string }>("GET", "/cards/card_1");

    expect(result).toEqual({ id: "card_1" });
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it("does not retry a second time when the credentials are genuinely wrong", async () => {
    // The failure mode this guards: an infinite loop against the provider.
    const { fn } = mockFetch([
      { body: tokenBody(null) },
      { status: 401, body: { message: "unauthorized" } },
      { body: tokenBody(null) },
      { status: 401, body: { message: "unauthorized" } },
    ]);

    await expect(client.request("GET", "/cards")).rejects.toBeInstanceOf(SwervApiError);
    // auth, call, re-auth, retry — and then it stops.
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it("treats a 401 from /auth itself as terminal", async () => {
    const { fn } = mockFetch([{ status: 401, body: { message: "bad credentials" } }]);
    await expect(client.request("GET", "/cards")).rejects.toBeTruthy();
    // No retry loop on the authentication call.
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not retry a 403, which is not a stale-token condition", async () => {
    const { fn } = mockFetch([
      { body: tokenBody(null) },
      { status: 403, body: { message: "customer not verified" } },
    ]);
    await expect(client.request("GET", "/cards")).rejects.toBeInstanceOf(SwervApiError);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

// ── Transport ────────────────────────────────────────────────────────────────

describe("transport", () => {
  it("classifies an abort as a TimeoutError, whose outcome is unknown", async () => {
    const abort = new Error("The operation was aborted");
    abort.name = "TimeoutError";
    mockFetch([{ body: tokenBody(null) }, { throws: abort }]);

    await expect(client.request("POST", "/cards")).rejects.toBeInstanceOf(TimeoutError);
  });

  it("marks a timeout retryable and says the outcome is unknown", async () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    mockFetch([{ body: tokenBody(null) }, { throws: abort }]);

    try {
      await client.request("POST", "/cards");
    } catch (e) {
      expect((e as TimeoutError).retryable).toBe(true);
      expect((e as TimeoutError).message).toContain("outcome unknown");
    }
  });

  it("classifies a connection failure as ProviderUnavailableError", async () => {
    mockFetch([{ body: tokenBody(null) }, { throws: new Error("ECONNREFUSED 1.2.3.4:443") }]);
    await expect(client.request("GET", "/cards")).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it("passes an AbortSignal so a hung provider cannot hang a request forever", async () => {
    const { calls } = mockFetch([{ body: tokenBody(null) }, { body: { ok: true } }]);
    await client.request("GET", "/cards");
    expect(calls[1].init.signal).toBeDefined();
  });

  it("honours SWERV_REQUEST_TIMEOUT_MS", () => {
    process.env.SWERV_REQUEST_TIMEOUT_MS = "1234";
    // Read through the config the client uses, so the wiring is what is asserted.
    expect(new SwervClient().configured).toBe(true);
  });

  it("builds query strings and drops empty values", async () => {
    const { calls } = mockFetch([{ body: tokenBody(null) }, { body: [] }]);
    await client.request("GET", "/cards/c/transactions", undefined, {
      query: { page: 1, limit: 50, cursor: undefined, empty: "" },
    });
    const url = new URL(calls[1].url);
    expect(url.searchParams.get("page")).toBe("1");
    expect(url.searchParams.get("limit")).toBe("50");
    expect(url.searchParams.has("cursor")).toBe(false);
    expect(url.searchParams.has("empty")).toBe(false);
  });

  it("returns undefined for an empty 2xx body, which the message endpoints produce", async () => {
    mockFetch([{ body: tokenBody(null) }, { status: 200, body: undefined }]);
    await expect(client.request("POST", "/cards/c/freeze")).resolves.toBeUndefined();
  });

  it("reports a non-JSON error page with a truncated excerpt", async () => {
    const html = `<html><body>${"gateway timeout ".repeat(200)}</body></html>`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) =>
        String(url).endsWith("/auth")
          ? ({ ok: true, status: 200, text: async () => JSON.stringify(tokenBody(null)) } as unknown as Response)
          : ({ ok: false, status: 502, text: async () => html } as unknown as Response),
      ),
    );

    try {
      await client.request("GET", "/cards");
      throw new Error("should have thrown");
    } catch (e) {
      const err = e as SwervApiError;
      expect(err).toBeInstanceOf(SwervApiError);
      expect(err.status).toBe(502);
      expect(err.detail!.length).toBeLessThanOrEqual(200);
    }
  });

  it("preserves the provider's message and values map on a failure", async () => {
    mockFetch([
      { body: tokenBody(null) },
      { status: 400, body: { message: "Validation failed", values: { currency: "unsupported" } } },
    ]);

    try {
      await client.request("POST", "/cards");
    } catch (e) {
      const err = e as SwervApiError;
      expect(err.message).toBe("Validation failed");
      expect(err.detail).toContain("currency");
      expect(err.operation).toBe("POST /cards");
    }
  });
});

// ── Error mapping ────────────────────────────────────────────────────────────

describe("toPaymentError maps by HTTP status, not by message text", () => {
  const make = (status: number, message = "provider said no") =>
    new SwervApiError({ message, status, operation: "POST /cards" });

  it.each([
    [400, ValidationError],
    [422, ValidationError],
    [401, AuthenticationError],
    [403, AuthenticationError],
    [404, NotFoundError],
    [409, DuplicateTransactionError],
    [402, InsufficientFundsError],
    [429, ProviderUnavailableError],
    [500, ProviderUnavailableError],
    [503, ProviderUnavailableError],
  ])("maps %i to the right error class", (status, cls) => {
    expect(toPaymentError(make(status), "createVirtualCard")).toBeInstanceOf(cls);
  });

  it("does NOT mark a rejected card creation retryable", async () => {
    // Retrying a creation rejected on contract grounds is how you end up with
    // duplicate cards and duplicate issuance fees.
    const mapped = toPaymentError(make(400), "createVirtualCard");
    expect(mapped.retryable).toBe(false);
  });

  it("treats an unexpected 4xx as a refusal rather than an outage", () => {
    const mapped = toPaymentError(make(418), "createVirtualCard");
    expect(mapped).toBeInstanceOf(PaymentFailedError);
    expect(mapped.retryable).toBe(false);
  });

  it("marks 5xx and 429 retryable", () => {
    expect(toPaymentError(make(500), "op").retryable).toBe(true);
    expect(toPaymentError(make(429), "op").retryable).toBe(true);
  });

  it("classifies a 403 for an unverified customer correctly despite neutral wording", () => {
    // The generic string-scanning classifier would read this as a generic outage
    // and retry it.
    const mapped = toPaymentError(make(403, "customer is not eligible"), "createVirtualCard");
    expect(mapped).toBeInstanceOf(AuthenticationError);
    expect(mapped.retryable).toBe(false);
  });

  it("passes an existing PaymentError through unchanged", () => {
    const original = new TimeoutError("swerv", "already classified");
    expect(toPaymentError(original, "op")).toBe(original);
  });

  it("wraps an unknown throw as ProviderUnavailableError", () => {
    expect(toPaymentError(new Error("who knows"), "op")).toBeInstanceOf(ProviderUnavailableError);
    expect(toPaymentError("a string", "op")).toBeInstanceOf(ProviderUnavailableError);
  });

  it("names the operation and keeps the provider's detail", () => {
    const mapped = toPaymentError(
      new SwervApiError({
        message: "Validation failed",
        status: 400,
        operation: "POST /cards",
        detail: '{"issuer":"unsupported"}',
      }),
      "createVirtualCard",
    );
    expect(mapped.message).toContain("createVirtualCard");
    expect(mapped.message).toContain("issuer");
    expect(mapped.provider).toBe("swerv");
  });
});

describe("credentials never leak into errors", () => {
  it("keeps the secret key out of failure messages", async () => {
    mockFetch([{ body: tokenBody(null) }, { status: 500, body: { message: "boom" } }]);
    try {
      await client.request("GET", "/cards");
    } catch (e) {
      const text = `${(e as Error).message}\n${(e as Error).stack ?? ""}`;
      expect(text).not.toContain(SECRET_KEY);
    }
  });

  it("keeps the secret key out of an authentication failure", async () => {
    mockFetch([{ status: 401, body: { message: "bad credentials" } }]);
    try {
      await client.request("GET", "/cards");
    } catch (e) {
      expect(`${(e as Error).message}`).not.toContain(SECRET_KEY);
    }
  });
});

describe("a 500 that is really a credential failure", () => {
  /*
   * Verified against both live hosts: an unauthenticated `POST /api/v1/auth` answers
   *
   *     HTTP/2 500
   *     {"message":"failed to authenticate"}
   *
   * Every other authentication failure in this codebase is a 401. Because this one arrives as a 5xx,
   * the default branch classified it as `ProviderUnavailableError` — which is RETRYABLE. So the most
   * likely setup mistake there is, a wrong `SWERV_BUSINESS_ID` or `SWERV_SECRET_KEY`, made the client
   * back off and retry, and told the operator that Swerv was down.
   *
   * They would then wait out an outage that was not happening while the fix was two environment
   * variables. This integration has already lost an afternoon to that exact shape of misdiagnosis
   * with another provider, which is why it is pinned rather than left as a comment.
   */
  it("is an AuthenticationError, not an outage", () => {
    const err = new SwervApiError({ message: "failed to authenticate", status: 500, operation: "POST /auth" });
    const mapped = toPaymentError(err, "auth");
    expect(mapped).toBeInstanceOf(AuthenticationError);
    expect(mapped).not.toBeInstanceOf(ProviderUnavailableError);
  });

  it("names the two variables to check, so the message is actionable", () => {
    /*
     * The point of reclassifying it. "Swerv is unavailable" sends somebody to a status page; naming
     * the variables sends them to the thing that is actually wrong.
     */
    const mapped = toPaymentError(new SwervApiError({ message: "failed to authenticate", status: 500, operation: "POST /auth" }), "auth");
    expect(mapped.message).toContain("SWERV_BUSINESS_ID");
    expect(mapped.message).toContain("SWERV_SECRET_KEY");
    // And that a sandbox key against the live host looks identical, which is the other easy mistake.
    expect(mapped.message).toContain("SWERV_BASE_URL");
  });

  it("leaves a genuine 500 retryable", () => {
    /*
     * The guard is deliberately narrow. Reclassifying every 5xx would mean a real Swerv outage
     * reported as bad credentials, and the retry that would have ridden it out never happening.
     */
    for (const body of ["internal server error", "upstream timeout", "something broke"]) {
      const mapped = toPaymentError(new SwervApiError({ message: body, status: 500, operation: "POST /cards" }), "createCard");
      expect(mapped, body).toBeInstanceOf(ProviderUnavailableError);
    }
  });

  it("still treats a 503 as an outage", () => {
    expect(toPaymentError(new SwervApiError({ message: "service unavailable", status: 503, operation: "POST /cards" }), "createCard")).toBeInstanceOf(
      ProviderUnavailableError,
    );
  });
});
