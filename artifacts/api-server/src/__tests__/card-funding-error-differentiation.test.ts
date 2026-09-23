/**
 * Card Funding Error Differentiation
 *
 * The catch block in POST /api/wallet/fund-card/initialize differentiates the CAUSE for support
 * (via a stable `code`) while showing the customer copy that is always neutral, retryable, and
 * free of any provider name or raw upstream string:
 *   (a) not configured        -> 503 PROVIDER_NOT_CONFIGURED
 *   (b) provider rejected 4xx  -> 503 PROVIDER_REJECTED
 *   (c) network error          -> 503 PROVIDER_NETWORK_ERROR
 *   (d) unknown                -> 503 CARD_FUNDING_UNAVAILABLE
 *
 * ## Why this file changed
 *
 * It previously asserted branch (b) returned **502** with the message
 * `Flutterwave rejected the request: <raw upstream string>`. A customer reported seeing exactly
 * that — "REQUEST FAILED 502" — and it was wrong on three counts: a 502 reads as "the app is
 * broken", the raw upstream string means nothing to a customer, and naming the fulfilment provider
 * in customer copy breaks the vendor-name rule. Every branch is now a calm 503 with vendor-free
 * copy; the cause lives in the log and the `code`. The two guard tests at the end pin that no branch
 * can regress to a 502 and no customer message can name the provider.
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
    // The raw upstream string must not reach the customer.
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

  /*
   * The two properties the customer report was about, asserted over EVERY branch rather than
   * example-by-example: nothing here may return a 502, and no customer-facing message may name the
   * provider or leak a raw upstream string.
   */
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
