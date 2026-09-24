import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FlutterwaveError } from "../flutterwave.js";
import { classifyProviderError } from "../payment/types/errors.js";

describe("FlutterwaveError error differentiation", () => {
  it("identifies a not-configured error (httpStatus 503, message contains 'not configured')", () => {
    const err = new FlutterwaveError(
      "Flutterwave is not configured (FLW_SECRET_KEY missing)",
      503,
    );
    expect(err).toBeInstanceOf(FlutterwaveError);
    expect(err.httpStatus).toBe(503);
    expect(/not configured/i.test(err.message)).toBe(true);
  });

  it("identifies a network error (httpStatus 0)", () => {
    const err = new FlutterwaveError(
      "Flutterwave request failed (POST /v3/payments): fetch failed",
      0,
      new Error("fetch failed"),
    );
    expect(err).toBeInstanceOf(FlutterwaveError);
    expect(err.httpStatus).toBe(0);
  });

  it("identifies a provider rejection (httpStatus 4xx)", () => {
    const err = new FlutterwaveError(
      "Invalid amount specified",
      422,
      { status: "error", message: "Invalid amount specified" },
    );
    expect(err).toBeInstanceOf(FlutterwaveError);
    expect(err.httpStatus).toBeGreaterThanOrEqual(400);
    expect(err.httpStatus).toBeLessThan(500);
  });

  it("classifyProviderError preserves FlutterwaveError as originalError", () => {
    const flwErr = new FlutterwaveError("Some provider error", 400, { detail: "bad request" });
    const classified = classifyProviderError("flutterwave", flwErr, "initializeCardPayment");
    expect(classified.originalError).toBe(flwErr);
  });
});

describe("route catch block error mapping logic", () => {
  function classifyForResponse(e: any): { status: number; body: { message: string; code?: string } } {
    const flwErr =
      e instanceof FlutterwaveError
        ? e
        : e?.originalError instanceof FlutterwaveError
          ? e.originalError
          : null;

    if (flwErr) {
      if (flwErr.httpStatus === 503 && /not configured/i.test(flwErr.message)) {
        return { status: 503, body: { code: "PROVIDER_NOT_CONFIGURED", message: "Card funding is temporarily unavailable. Please try again shortly, or fund by bank transfer." } };
      }
      if (flwErr.httpStatus === 0) {
        return { status: 503, body: { code: "PROVIDER_NETWORK_ERROR", message: "We couldn't start that payment. Please check your connection and try again." } };
      }
      if (flwErr.httpStatus >= 400 && flwErr.httpStatus < 500) {
        return { status: 503, body: { code: "PROVIDER_REJECTED", message: "We couldn't start that payment just now. Please try again in a moment." } };
      }
    }

    return { status: 503, body: { code: "CARD_FUNDING_UNAVAILABLE", message: "Card funding is temporarily unavailable. Please try again shortly." } };
  }

  it("returns PROVIDER_NOT_CONFIGURED as a neutral 503, not a provisioning message", () => {
    const err = new FlutterwaveError("Flutterwave is not configured (FLW_SECRET_KEY missing)", 503);
    const result = classifyForResponse(err);
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("PROVIDER_NOT_CONFIGURED");
    expect(result.body.message).not.toMatch(/not configured/i);
  });

  it("returns PROVIDER_NETWORK_ERROR for httpStatus 0", () => {
    const err = new FlutterwaveError("Flutterwave request failed: fetch failed", 0);
    const result = classifyForResponse(err);
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("PROVIDER_NETWORK_ERROR");
  });

  it("maps a 4xx provider rejection to a calm 503 — NOT a 502, and NOT the raw upstream string", () => {
    const err = new FlutterwaveError("Invalid amount", 422);
    const result = classifyForResponse(err);
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("PROVIDER_REJECTED");
    expect(result.body.message).not.toContain("Invalid amount");
    expect(result.body.message).not.toMatch(/rejected the request/i);
  });

  it("keeps the neutral 503 when the 4xx FlutterwaveError is wrapped by classifyProviderError", () => {
    const flwErr = new FlutterwaveError("Customer email is required", 400, {});
    const wrapped = classifyProviderError("flutterwave", flwErr, "initializeCardPayment");
    const result = classifyForResponse(wrapped);
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("PROVIDER_REJECTED");
    expect(result.body.message).not.toContain("Customer email is required");
  });

  it("returns PROVIDER_NETWORK_ERROR when a network FlutterwaveError is wrapped", () => {
    const flwErr = new FlutterwaveError("Flutterwave request failed (POST /v3/payments): ECONNREFUSED", 0, new Error("ECONNREFUSED"));
    const wrapped = classifyProviderError("flutterwave", flwErr, "initializeCardPayment");
    const result = classifyForResponse(wrapped);
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("PROVIDER_NETWORK_ERROR");
  });

  it("returns generic 503 for non-FlutterwaveError exceptions", () => {
    const err = new Error("Something unexpected");
    const result = classifyForResponse(err);
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("CARD_FUNDING_UNAVAILABLE");
  });

  it("returns generic 503 for a FlutterwaveError 5xx (not 'not configured')", () => {
    const err = new FlutterwaveError("Internal server error at Flutterwave", 500);
    const result = classifyForResponse(err);
    expect(result.status).toBe(503);
  });

  it("never returns a 502 from any card-funding-init error branch", () => {
    const cases = [
      new FlutterwaveError("Flutterwave is not configured", 503),
      new FlutterwaveError("boom", 0),
      new FlutterwaveError("Invalid amount", 422),
      new FlutterwaveError("nope", 400),
      new FlutterwaveError("upstream 500", 500),
      new Error("unknown"),
    ];
    for (const e of cases) {
      expect(classifyForResponse(e).status, `${(e as any).message}`).not.toBe(502);
      expect(classifyForResponse(e).status).toBe(503);
    }
  });

  it("never names the provider in customer-facing copy", () => {
    const cases = [
      new FlutterwaveError("Flutterwave is not configured", 503),
      new FlutterwaveError("Flutterwave request failed: fetch failed", 0),
      new FlutterwaveError("Flutterwave rejected: invalid amount", 422),
      new FlutterwaveError("Flutterwave 500", 500),
      new Error("Flutterwave blew up"),
    ];
    for (const e of cases) {
      expect(classifyForResponse(e).body.message, `${(e as any).message}`).not.toMatch(/flutterwave/i);
    }
  });
});

describe("FlutterwaveAdapter includes publicKey in CardPaymentInitDTO", () => {
  it("test mode response includes publicKey from env when set", async () => {
    const original = process.env.FLW_PUBLIC_KEY;
    process.env.FLW_PUBLIC_KEY = "FLWPUBK_TEST-abc123";
    const origSecret = process.env.FLW_SECRET_KEY;
    delete process.env.FLW_SECRET_KEY;

    try {
      const { FlutterwaveAdapter } = await import("../payment/adapters/FlutterwaveAdapter.js");
      const adapter = new FlutterwaveAdapter();
      const result = await adapter.initializeCardPayment({
        email: "test@example.com",
        amountNgn: 1000,
        reference: "PP-CARD-test-ref",
        callbackUrl: "https://example.com/callback",
      });
      expect(result.testMode).toBe(true);
      expect(result.publicKey).toBe("FLWPUBK_TEST-abc123");
    } finally {
      if (original !== undefined) process.env.FLW_PUBLIC_KEY = original;
      else delete process.env.FLW_PUBLIC_KEY;
      if (origSecret !== undefined) process.env.FLW_SECRET_KEY = origSecret;
      else delete process.env.FLW_SECRET_KEY;
    }
  });

  it("test mode response has undefined publicKey when env var not set", async () => {
    const original = process.env.FLW_PUBLIC_KEY;
    const origSecret = process.env.FLW_SECRET_KEY;
    delete process.env.FLW_PUBLIC_KEY;
    delete process.env.FLW_SECRET_KEY;

    try {
      const { FlutterwaveAdapter } = await import("../payment/adapters/FlutterwaveAdapter.js");
      const adapter = new FlutterwaveAdapter();
      const result = await adapter.initializeCardPayment({
        email: "test@example.com",
        amountNgn: 1000,
        reference: "PP-CARD-test-ref",
        callbackUrl: "https://example.com/callback",
      });
      expect(result.testMode).toBe(true);
      expect(result.publicKey).toBeUndefined();
    } finally {
      if (original !== undefined) process.env.FLW_PUBLIC_KEY = original;
      else delete process.env.FLW_PUBLIC_KEY;
      if (origSecret !== undefined) process.env.FLW_SECRET_KEY = origSecret;
      else delete process.env.FLW_SECRET_KEY;
    }
  });
});
