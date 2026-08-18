import { describe, expect, it, vi } from "vitest";
import { ApiError, CollectClient, newIdempotencyKey } from "./api.js";

function stubFetch(response: {
  status: number;
  body?: unknown;
  text?: string;
}): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const text = response.text ?? (response.body === undefined ? "" : JSON.stringify(response.body));
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      text: async () => text,
    } as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const client = (fetchImpl: typeof fetch, baseUrl = "https://api.test") =>
  new CollectClient({ baseUrl, fetchImpl });

describe("making a request", () => {
  it("sends the session cookie on every request", async () => {
    /*
     * The session is an HttpOnly cookie, so the ONLY way it reaches the API is
     * `credentials: "include"`. Omitting it would make every request silently
     * unauthenticated — the client would look like it worked and 401 everywhere.
     */
    const { fetchImpl, calls } = stubFetch({ status: 200, body: { ok: true } });
    await client(fetchImpl).get("/v1/me");
    expect(calls[0]!.init.credentials).toBe("include");
  });

  it("composes the path onto the base url without a double slash", async () => {
    const { fetchImpl, calls } = stubFetch({ status: 200, body: {} });
    await client(fetchImpl, "https://api.test/").get("/v1/payments");
    expect(calls[0]!.url).toBe("https://api.test/v1/payments");
  });

  it("appends query parameters, skipping undefined ones", async () => {
    const { fetchImpl, calls } = stubFetch({ status: 200, body: {} });
    await client(fetchImpl).get("/v1/payments", { query: { limit: 25, status: undefined } });
    expect(calls[0]!.url).toBe("https://api.test/v1/payments?limit=25");
  });

  it("attaches an idempotency key header when given one", async () => {
    const { fetchImpl, calls } = stubFetch({ status: 201, body: {} });
    await client(fetchImpl).post("/v1/payments", { amount: 1 }, { idempotencyKey: "abc123" });
    expect((calls[0]!.init.headers as Record<string, string>)["x-idempotency-key"]).toBe("abc123");
  });

  it("returns undefined for a 204", async () => {
    const { fetchImpl } = stubFetch({ status: 204 });
    await expect(client(fetchImpl).delete("/v1/api_keys/k_1")).resolves.toBeUndefined();
  });
});

describe("error mapping", () => {
  it("preserves the backend's code, message and retryable flag", async () => {
    const { fetchImpl } = stubFetch({
      status: 403,
      body: { error: { code: "authorization_error", message: "The developer role does not have payouts:write.", retryable: false } },
    });
    const error = await client(fetchImpl).get("/v1/x").catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(403);
    expect(error.code).toBe("authorization_error");
    expect(error.retryable).toBe(false);
  });

  it("recognises an unauthenticated response so the UI can route to sign-in", async () => {
    const { fetchImpl } = stubFetch({
      status: 401,
      body: { error: { code: "authentication_error", message: "Sign in again.", retryable: false } },
    });
    const error = await client(fetchImpl).get("/v1/me").catch((e) => e);
    expect(error.isUnauthenticated).toBe(true);
  });

  it("recognises an MFA-required response distinctly from a plain denial", async () => {
    // The dashboard prompts for the second factor rather than showing "permission denied".
    const { fetchImpl } = stubFetch({
      status: 403,
      body: { error: { code: "mfa_required", message: "Two-factor authentication is required.", retryable: false } },
    });
    const error = await client(fetchImpl).get("/v1/payments").catch((e) => e);
    expect(error.needsMfa).toBe(true);
  });

  it("treats a 202 as pending, never as a failure", async () => {
    /*
     * The most important negative. An indeterminate money movement is a 202 with a
     * non-failure message; the backend built that distinction deliberately and the UI must
     * not collapse it into an error toast that implies the money did not move.
     */
    const { fetchImpl } = stubFetch({
      status: 202,
      body: { error: { code: "provider_status_unknown", message: "The outcome is being verified.", retryable: false } },
    });
    const error = await client(fetchImpl).post("/v1/payments").catch((e) => e);
    expect(error.isPending).toBe(true);
    expect(error.message).not.toMatch(/failed|declined/i);
  });

  it("reports a transport failure as a network error, not an invented status", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const error = await client(fetchImpl).get("/v1/me").catch((e) => e);
    expect(error.status).toBe(0);
    expect(error.code).toBe("network_error");
  });

  it("does not choke on an error body that is not JSON", async () => {
    const { fetchImpl } = stubFetch({ status: 502, text: "<html>Bad Gateway</html>" });
    const error = await client(fetchImpl).get("/v1/x").catch((e) => e);
    expect(error.status).toBe(502);
    // The offending HTML is not surfaced as the message.
    expect(error.message).not.toContain("<html>");
  });
});

describe("idempotency keys", () => {
  it("are unique per call", () => {
    const keys = new Set(Array.from({ length: 100 }, () => newIdempotencyKey()));
    expect(keys.size).toBe(100);
  });
});
