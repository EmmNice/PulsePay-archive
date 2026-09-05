/**
 * A payment grant authorises THIS payment, not any payment of its kind.
 *
 * ## What was missing
 *
 * `consumeTxnBiometricGrant` checked the scope ("a transfer"), the device and the
 * expiry. It did not check the amount, so the figure the customer approved with their
 * face and the figure that actually left the wallet were two separate facts and nothing
 * compared them. Inside the 90-second window, a request reaching the debit route with a
 * different amount was honoured: a transfer had been authorised, and a transfer is what
 * arrived.
 *
 * Face ID proves the customer is present. It does not prove they consented to a number
 * they were never shown. Binding the amount is what closes that gap, and these tests
 * pin it — including the compatibility case, because a grant with no amount must keep
 * behaving exactly as it did before rather than refusing every payment from a shipped
 * app build.
 */
import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { issueTxnBiometricGrant, consumeTxnBiometricGrant } = await import("../biometricPin.js");

type Holder = Parameters<typeof issueTxnBiometricGrant>[0];
const holder = (): Holder => ({} as Holder);

describe("a grant bound to an amount", () => {
  it("authorises the amount it was minted for", () => {
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 5000);
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 5000);
    expect(result.ok).toBe(true);
  });

  it("refuses a larger amount than the customer approved", () => {
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 100);
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 500_000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("amount");
  });

  it("refuses a smaller amount too — the rule is equality, not a ceiling", () => {
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 5000);
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 4999);
    expect(result.ok).toBe(false);
  });

  it("refuses a request that omits the amount entirely", () => {
    // Otherwise the check would be optional from the caller's side, and leaving the
    // field out would be the way round it.
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 5000);
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), null);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("amount");
  });

  it("still burns the grant on an amount mismatch", () => {
    /*
     * Single-use has to mean single-ATTEMPT, or an attacker could walk the amount up
     * against one live grant until something was accepted.
     */
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 100);
    expect(consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 999).ok).toBe(false);

    const retry = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 100);
    expect(retry.ok).toBe(false);
    if (!retry.ok) expect(retry.reason).toBe("absent");
  });

  it("tolerates floating-point noise, because the two sides arrive by different routes", () => {
    // 1000.1 + 0.2 is not 1000.3 in IEEE 754. Comparing raw doubles would refuse a
    // perfectly legitimate payment for a reason no log would explain.
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 1000.3);
    const result = consumeTxnBiometricGrant(
      s,
      nonce,
      "transfer",
      "device-1",
      new Date(),
      1000.1 + 0.2,
    );
    expect(result.ok).toBe(true);
  });

  it("distinguishes amounts that differ by one kobo", () => {
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 100.0);
    expect(
      consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 100.01).ok,
    ).toBe(false);
  });
});

describe("compatibility: a grant with no amount", () => {
  it("behaves exactly as it did before — the amount is not compared", () => {
    /*
     * Required, not merely convenient. `card_reveal` and `card_terminate` move no
     * value, and a shipped app build that authorises without sending an amount must
     * keep working rather than lose biometric payments to a server deploy.
     */
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "card_reveal", "device-1");
    const result = consumeTxnBiometricGrant(s, nonce, "card_reveal", "device-1");
    expect(result.ok).toBe(true);
  });

  it("accepts a request that does send an amount", () => {
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1");
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 250);
    expect(result.ok).toBe(true);
  });

  it("treats a zero or negative amount as no amount at all", () => {
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 0);
    expect(consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 0).ok).toBe(true);

    const s2 = holder();
    const g2 = issueTxnBiometricGrant(s2, "transfer", "device-1", new Date(), -50);
    expect(consumeTxnBiometricGrant(s2, g2.nonce, "transfer", "device-1", new Date(), -50).ok).toBe(
      true,
    );
  });

  it("ignores a non-finite amount rather than binding to it", () => {
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), Number.NaN);
    expect(consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 42).ok).toBe(true);
  });
});

describe("the existing guarantees are unchanged", () => {
  it("still refuses a wrong scope even when the amount matches", () => {
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 100);
    const result = consumeTxnBiometricGrant(s, nonce, "card_fund", "device-1", new Date(), 100);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("scope");
  });

  it("still refuses a wrong device even when the amount matches", () => {
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 100);
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-2", new Date(), 100);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("mismatch");
  });

  it("still refuses a wrong nonce even when the amount matches", () => {
    const s = holder();
    issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 100);
    const result = consumeTxnBiometricGrant(s, "not-the-nonce", "transfer", "device-1", new Date(), 100);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("mismatch");
  });

  it("still expires, amount or no amount", () => {
    const start = new Date();
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", start, 100);
    const tooLate = new Date(start.getTime() + 10 * 60 * 1000);
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", tooLate, 100);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("expired");
  });

  it("checks the amount LAST, so a scope or device failure is still reported as such", () => {
    // The reasons drive the audit trail. A device mismatch reported as an amount
    // problem would hide the more serious of the two.
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 100);
    const result = consumeTxnBiometricGrant(s, nonce, "card_fund", "device-1", new Date(), 999);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("scope");
  });
});
