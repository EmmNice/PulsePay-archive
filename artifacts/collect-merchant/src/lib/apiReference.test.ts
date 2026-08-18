import { describe, expect, it } from "vitest";
import { API_REFERENCE, allEndpoints } from "./apiReference.js";

describe("the API reference manifest", () => {
  it("documents every section with at least one endpoint", () => {
    expect(API_REFERENCE.length).toBeGreaterThan(0);
    for (const section of API_REFERENCE) {
      expect(section.title.length, section.title).toBeGreaterThan(0);
      expect(section.endpoints.length, section.title).toBeGreaterThan(0);
    }
  });

  it("gives every endpoint a method, path, summary and auth", () => {
    for (const endpoint of allEndpoints()) {
      expect(["GET", "POST", "DELETE"]).toContain(endpoint.method);
      expect(endpoint.path.startsWith("/v1/"), endpoint.path).toBe(true);
      expect(endpoint.summary.length, endpoint.path).toBeGreaterThan(5);
      expect(endpoint.auth.length, endpoint.path).toBeGreaterThan(0);
    }
  });

  it("states the minor-unit contract where money is created", () => {
    /*
     * The one thing an integrator gets wrong if it is not said. The payment-creation doc
     * must spell out that amounts are minor units — a decimal there is the classic
     * hundred-fold error.
     */
    const createPayment = allEndpoints().find((e) => e.method === "POST" && e.path === "/v1/payments");
    expect(createPayment?.notes?.some((n) => /minor units/i.test(n))).toBe(true);
  });

  it("warns that the payer amount is the fee-inclusive transfer amount", () => {
    // Documented on both the create response and the public checkout, because getting it
    // wrong produces an underpayment the provider auto-reverses.
    const mentions = allEndpoints().filter((e) =>
      e.notes?.some((n) => /amountToTransfer/.test(n)),
    );
    expect(mentions.length).toBeGreaterThanOrEqual(2);
  });

  it("documents the webhook verification recipe", () => {
    const register = allEndpoints().find((e) => e.path === "/v1/webhook_endpoints" && e.method === "POST");
    expect(register?.notes?.some((n) => /HMAC-SHA256/.test(n))).toBe(true);
    expect(register?.notes?.some((n) => /once/i.test(n))).toBe(true);
  });

  it("records that only a session may manage API keys", () => {
    const createKey = allEndpoints().find((e) => e.path === "/v1/api_keys" && e.method === "POST");
    expect(createKey?.notes?.some((n) => /never mint another key/i.test(n))).toBe(true);
  });

  it("has no duplicate method+path entries", () => {
    const seen = new Set<string>();
    for (const e of allEndpoints()) {
      const key = `${e.method} ${e.path}`;
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
    }
  });
});
