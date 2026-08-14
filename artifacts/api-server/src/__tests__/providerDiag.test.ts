import { describe, it, expect, beforeEach } from "vitest";

import {
  scrubProviderMessage,
  recordProviderFailure,
  recentProviderFailures,
  resetProviderFailures,
} from "../providerDiag";

/**
 * Provider failure diagnostics.
 *
 * This buffer exists so an admin can read why a provider refused a call without
 * server log access. That makes it a place provider error text comes to rest,
 * and provider error text routinely echoes the request that caused it — so the
 * property worth pinning is that a card number or a BVN cannot survive the trip
 * into it. The PCI work removed cardholder data from the database; a debugging
 * aid must not quietly put it back.
 */
describe("scrubProviderMessage", () => {
  it("removes a PAN echoed back in a rejection", () => {
    const scrubbed = scrubProviderMessage('{"message":"card 4111111111111111 declined"}');
    expect(scrubbed).not.toContain("4111111111111111");
    expect(scrubbed).toContain("[redacted:16-digits]");
  });

  it("removes a BVN echoed back in a rejection", () => {
    const scrubbed = scrubProviderMessage("BVN 22345678901 could not be verified");
    expect(scrubbed).not.toContain("22345678901");
    expect(scrubbed).toContain("[redacted:11-digits]");
  });

  it("removes digit runs that were spaced or hyphenated by the provider", () => {
    const scrubbed = scrubProviderMessage("pan 4111 1111 1111 1111 / 5399-8342-1234-5678");
    expect(scrubbed).not.toMatch(/4111 1111/);
    expect(scrubbed).not.toMatch(/5399-8342/);
  });

  it("keeps short numbers that carry the diagnosis", () => {
    // A status code, an amount or an expiry is the useful part of the message.
    const scrubbed = scrubProviderMessage("HTTP 400 rejected, amount 2500.00, expiry 09/28");
    expect(scrubbed).toContain("400");
    expect(scrubbed).toContain("2500.00");
    expect(scrubbed).toContain("09/28");
  });

  it("drops bearer tokens and keyed secrets", () => {
    const scrubbed = scrubProviderMessage(
      'auth failed for Bearer sk_live_abc123DEF456 with {"api_key":"sk_live_zzz999"}',
    );
    expect(scrubbed).not.toContain("sk_live_abc123DEF456");
    expect(scrubbed).not.toContain("sk_live_zzz999");
    expect(scrubbed).toContain("[redacted]");
  });

  it("bounds message length so one provider dump cannot fill the buffer", () => {
    expect(scrubProviderMessage("x".repeat(5000)).length).toBeLessThanOrEqual(600);
  });
});

describe("recordProviderFailure", () => {
  beforeEach(() => resetProviderFailures());

  it("keeps the provider's status and code alongside the message", () => {
    recordProviderFailure("allawee", "POST /customers", {
      message: "customer rejected",
      status: 422,
      code: "BVN_MISMATCH",
    });
    const [failure] = recentProviderFailures();
    expect(failure).toMatchObject({
      provider: "allawee",
      operation: "POST /customers",
      status: 422,
      code: "BVN_MISMATCH",
      message: "customer rejected",
    });
    expect(Date.parse(failure.at)).not.toBeNaN();
  });

  it("returns newest first and stays bounded", () => {
    for (let i = 0; i < 40; i++) {
      recordProviderFailure("allawee", `op-${i}`, new Error(`failure ${i}`));
    }
    const failures = recentProviderFailures();
    expect(failures.length).toBeLessThanOrEqual(25);
    expect(failures[0].operation).toBe("op-39");
  });

  it("keeps field-level detail, which is often the only diagnostic part", () => {
    // Allawee answers a rejected registration with the summary "Validation
    // failed" and names the offending field only in the body.
    recordProviderFailure("allawee", "POST /customers", {
      message: "Validation failed",
      status: 400,
      detail: [{ field: "dateOfBirth", issue: "required" }],
    });
    const [failure] = recentProviderFailures();
    expect(failure.detail).toContain("dateOfBirth");
    expect(failure.detail).toContain("required");
  });

  it("scrubs detail as well as message", () => {
    recordProviderFailure("allawee", "POST /customers", {
      message: "Validation failed",
      detail: '{"bvn":"22345678901"}',
    });
    expect(recentProviderFailures()[0].detail).not.toContain("22345678901");
  });

  it("scrubs on the way in, not on the way out", () => {
    // Storing raw and filtering at read time would leave sensitive text sitting
    // in process memory, and one forgotten reader would expose it.
    recordProviderFailure("allawee", "POST /cards", new Error("pan 4111111111111111 refused"));
    expect(recentProviderFailures()[0].message).not.toContain("4111111111111111");
  });

  it("survives a thrown non-Error", () => {
    recordProviderFailure("allawee", "POST /cards", "plain string failure");
    expect(recentProviderFailures()[0].message).toBe("plain string failure");
  });
});
