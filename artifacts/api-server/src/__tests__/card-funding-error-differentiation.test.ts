/**
 * Card Funding Error Differentiation
 *
 * The catch block in POST /api/wallet/fund-card/initialize must differentiate:
 *   (a) Flutterwave not configured (FLW_SECRET_KEY missing) -> 503 PROVIDER_NOT_CONFIGURED
 *   (b) Provider rejected the request (4xx) -> 502 PROVIDER_REJECTED
 *   (c) Network error reaching Flutterwave -> 503 PROVIDER_NETWORK_ERROR
 *   (d) Unknown error -> generic 503
 *
 * These tests validate the FlutterwaveError classification logic and the
 * FlutterwaveAdapter publicKey propagation independently of the HTTP layer.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FlutterwaveError } from "../flutterwave.js";
import { classifyProviderError } from "../payment/types/errors.js";

// ── FlutterwaveError classification (what the route catch block inspects) ─────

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
    // The classified error should store the original FlutterwaveError
    expect(classified.originalError).toBe(flwErr);
  });
});

// ── Route-level error mapping logic (unit test of the classification) ─────────

describe("route catch block error mapping logic", () => {
  /**
   * This mirrors the exact logic in the route handler catch block.
   * Given an error, returns the response that would be sent.
   */
  function classifyForResponse(e: any): { status: number; body: { message: string; code?: string } } {
    const flwErr =
      e instanceof FlutterwaveError
        ? e
        : e?.originalError instanceof FlutterwaveError
          ? e.originalError
          : null;

    if (flwErr) {
      if (flwErr.httpStatus === 503 && /not configured/i.test(flwErr.message)) {
        return { status: 503, body: { message: "Flutterwave is not configured", code: "PROVIDER_NOT_CONFIGURED" } };
      }
      if (flwErr.httpStatus === 0) {
        return { status: 503, body: { message: "Could not reach the payment provider. Please try again.", code: "PROVIDER_NETWORK_ERROR" } };
      }
      if (flwErr.httpStatus >= 400 && flwErr.httpStatus < 500) {
        return { status: 502, body: { message: `Flutterwave rejected the request: ${flwErr.message}`, code: "PROVIDER_REJECTED" } };
      }
    }

    return { status: 503, body: { message: "Card funding is temporarily unavailable. Please try again shortly." } };
  }

  it("returns PROVIDER_NOT_CONFIGURED for a raw FlutterwaveError with 503 + not configured", () => {
    const err = new FlutterwaveError("Flutterwave is not configured (FLW_SECRET_KEY missing)", 503);
    const result = classifyForResponse(err);
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("PROVIDER_NOT_CONFIGURED");
    expect(result.body.message).toBe("Flutterwave is not configured");
  });

  it("returns PROVIDER_NETWORK_ERROR for httpStatus 0", () => {
    const err = new FlutterwaveError("Flutterwave request failed: fetch failed", 0);
    const result = classifyForResponse(err);
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("PROVIDER_NETWORK_ERROR");
    expect(result.body.message).toBe("Could not reach the payment provider. Please try again.");
  });

  it("returns PROVIDER_REJECTED for httpStatus 4xx", () => {
    const err = new FlutterwaveError("Invalid amount", 422);
    const result = classifyForResponse(err);
    expect(result.status).toBe(502);
    expect(result.body.code).toBe("PROVIDER_REJECTED");
    expect(result.body.message).toContain("Flutterwave rejected the request:");
    expect(result.body.message).toContain("Invalid amount");
  });

  it("returns PROVIDER_REJECTED when FlutterwaveError is wrapped as originalError (via classifyProviderError)", () => {
    const flwErr = new FlutterwaveError("Customer email is required", 400, {});
    const wrapped = classifyProviderError("flutterwave", flwErr, "initializeCardPayment");
    const result = classifyForResponse(wrapped);
    expect(result.status).toBe(502);
    expect(result.body.code).toBe("PROVIDER_REJECTED");
    expect(result.body.message).toContain("Customer email is required");
  });

  it("returns PROVIDER_NETWORK_ERROR when network FlutterwaveError is wrapped", () => {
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
    expect(result.body.message).toBe("Card funding is temporarily unavailable. Please try again shortly.");
    expect(result.body.code).toBeUndefined();
  });

  it("returns generic 503 for FlutterwaveError with 5xx (not 'not configured')", () => {
    const err = new FlutterwaveError("Internal server error at Flutterwave", 500);
    const result = classifyForResponse(err);
    expect(result.status).toBe(503);
    expect(result.body.message).toBe("Card funding is temporarily unavailable. Please try again shortly.");
  });
});

// ── FlutterwaveAdapter publicKey propagation ─────────────────────────────────

describe("FlutterwaveAdapter includes publicKey in CardPaymentInitDTO", () => {
  it("test mode response includes publicKey from env when set", async () => {
    // Set the env var for this test
    const original = process.env.FLW_PUBLIC_KEY;
    process.env.FLW_PUBLIC_KEY = "FLWPUBK_TEST-abc123";
    // Unset FLW_SECRET_KEY to force test mode
    const origSecret = process.env.FLW_SECRET_KEY;
    delete process.env.FLW_SECRET_KEY;

    try {
      // Dynamic import to pick up env changes (paymentConfig uses lazy getters)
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
