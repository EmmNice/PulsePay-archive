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
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 5000);
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), null);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("amount");
  });

  it("still burns the grant on an amount mismatch", () => {
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 100);
    expect(consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 999).ok).toBe(false);

    const retry = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", new Date(), 100);
    expect(retry.ok).toBe(false);
    if (!retry.ok) expect(retry.reason).toBe("absent");
  });

  it("tolerates floating-point noise, because the two sides arrive by different routes", () => {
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
    const s = holder();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", new Date(), 100);
    const result = consumeTxnBiometricGrant(s, nonce, "card_fund", "device-1", new Date(), 999);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("scope");
  });
});
