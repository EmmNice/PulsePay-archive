import { describe, expect, it } from "vitest";
import { ApiError, CheckoutClient } from "./api.js";

function stub(response: { status: number; body?: unknown; text?: string }) {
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

const client = (fetchImpl: typeof fetch) =>
  new CheckoutClient({ baseUrl: "https://api.test", fetchImpl });

describe("the client is read-only by construction", () => {
  it("exposes ONLY a get method", () => {
    /*
     * THE STRUCTURAL GUARANTEE.
     *
     * Checkout must never be able to move money. Rather than relying on every future page
     * author to remember that, the client simply has no mutating method to reach for. If
     * someone adds one, this test fails and the decision has to be argued.
     */
    const methods = Object.getOwnPropertyNames(CheckoutClient.prototype).filter(
      (name) => name !== "constructor",
    );
    expect(methods).toEqual(["get"]);
  });

  it("issues GET, and does not let a caller choose the method", async () => {
    const { fetchImpl, calls } = stub({ status: 200, body: {} });
    await client(fetchImpl).get("/v1/checkout/pay_1");
    expect(calls[0]!.init.method).toBe("GET");
  });

  it("sends NO credentials, so a merchant session can never ride along", async () => {
    // A payer holds no session; the payment id is the capability. Omitting credentials means
    // a dashboard cookie cannot be attached even on a shared registrable domain.
    const { fetchImpl, calls } = stub({ status: 200, body: {} });
    await client(fetchImpl).get("/v1/checkout/pay_1");
    expect(calls[0]!.init.credentials).toBe("omit");
  });
});

describe("error handling", () => {
  it("reports an unknown checkout as not found", async () => {
    const { fetchImpl } = stub({
      status: 404,
      body: { error: { code: "not_found", message: "Checkout not found.", retryable: false } },
    });
    const error = await client(fetchImpl)
      .get("/v1/checkout/nope")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).isNotFound).toBe(true);
  });

  it("distinguishes an unreachable API from an API that answered", async () => {
    const fetchImpl = (async () => {
      throw new Error("dns");
    }) as unknown as typeof fetch;
    const error = await client(fetchImpl)
      .get("/v1/checkout/pay_1")
      .catch((caught: unknown) => caught);
    expect((error as ApiError).isNetwork).toBe(true);
    expect((error as ApiError).retryable).toBe(true);
  });

  it("throws on an error envelope even when the status is 2xx", async () => {
    // The backend answers 202 with an `{ error }` body for an indeterminate outcome, and
    // `response.ok` is true for 202 — so status alone is not enough.
    const { fetchImpl } = stub({
      status: 202,
      body: {
        error: { code: "provider_status_unknown", message: "Not yet known.", retryable: false },
      },
    });
    const error = await client(fetchImpl)
      .get("/v1/checkout/pay_1")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("provider_status_unknown");
  });

  it("composes the path without a double slash", async () => {
    const { fetchImpl, calls } = stub({ status: 200, body: {} });
    await new CheckoutClient({ baseUrl: "https://api.test/", fetchImpl }).get("/v1/checkout/x");
    expect(calls[0]!.url).toBe("https://api.test/v1/checkout/x");
  });
});
