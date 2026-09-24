import { describe, expect, it } from "vitest";
import {
  MANDATE_MIN_HEADROOM_NGN,
  authorisationMethodOf,
  authorisedCeilingFor,
  checkMandate,
} from "../mandate";

describe("what the customer authorised", () => {
  it("leaves headroom over the amount, so a ₦1 tariff move does not need re-authorising", () => {
    expect(authorisedCeilingFor(1000)).toBeGreaterThan(1000);
  });

  it("clears the convenience fee even on a small subscription", () => {
    expect(authorisedCeilingFor(100)).toBeGreaterThanOrEqual(100 + MANDATE_MIN_HEADROOM_NGN);
  });

  it("stays proportional on a large one, rather than a flat allowance", () => {
    expect(authorisedCeilingFor(500_000)).toBeGreaterThan(500_000 + MANDATE_MIN_HEADROOM_NGN);
  });

  it("is bounded — an order-of-magnitude price error is nowhere near allowed", () => {
    expect(authorisedCeilingFor(1000)).toBeLessThan(2000);
    expect(authorisedCeilingFor(20_000)).toBeLessThan(40_000);
  });

  it("is money-shaped, so it can be written to a numeric(12,2) column", () => {
    const ceiling = authorisedCeilingFor(1999.99);
    expect(Number.isFinite(ceiling)).toBe(true);
    expect(ceiling).toBe(Math.round(ceiling * 100) / 100);
  });
});

describe("whether a cycle may be charged", () => {
  const ceiling = authorisedCeilingFor(1000);

  it("allows the price the customer signed up for", () => {
    expect(checkMandate({ amount: 1000, storedAmount: 1000, authorisedMaxAmount: ceiling }).ok).toBe(true);
  });

  it("allows a rise within the ceiling", () => {
    expect(checkMandate({ amount: 1200, storedAmount: 1000, authorisedMaxAmount: ceiling }).ok).toBe(true);
  });

  it("REFUSES a rise beyond the ceiling", () => {
    const result = checkMandate({ amount: 1400, storedAmount: 1000, authorisedMaxAmount: ceiling });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/confirm/i);
  });

  it("always allows a price that has FALLEN", () => {
    expect(checkMandate({ amount: 400, storedAmount: 1000, authorisedMaxAmount: null }).ok).toBe(true);
  });

  it("grandfathers a legacy row at its stored amount", () => {
    expect(checkMandate({ amount: 1000, storedAmount: 1000, authorisedMaxAmount: null }).ok).toBe(true);
  });

  it("but NEVER re-prices a legacy row upward", () => {
    const result = checkMandate({ amount: 1001, storedAmount: 1000, authorisedMaxAmount: null });
    expect(result.ok).toBe(false);
    expect(result.ceiling).toBeNull();
  });

  it("reads a ceiling stored as a numeric string, as the database returns it", () => {
    expect(checkMandate({ amount: 1200, storedAmount: 1000, authorisedMaxAmount: "1300.00" }).ok).toBe(true);
    expect(checkMandate({ amount: 1400, storedAmount: 1000, authorisedMaxAmount: "1300.00" }).ok).toBe(false);
  });

  it("treats an unparseable ceiling as no ceiling rather than as permission", () => {
    const result = checkMandate({ amount: 1200, storedAmount: 1000, authorisedMaxAmount: "not-a-number" });
    expect(result.ok).toBe(false);
  });
});

describe("which authorisation was satisfied", () => {
  it("records a passkey, a biometric and a PIN distinctly", () => {
    expect(authorisationMethodOf({ body: { webauthnAuthorization: "nonce" } })).toBe("webauthn");
    expect(authorisationMethodOf({ body: { biometricAuthorization: "nonce" } })).toBe("biometric");
    expect(authorisationMethodOf({ body: { pin: "1234" } })).toBe("pin");
  });

  it("follows the gate's own precedence when more than one is present", () => {
    expect(
      authorisationMethodOf({ body: { webauthnAuthorization: "a", biometricAuthorization: "b", pin: "1234" } }),
    ).toBe("webauthn");
    expect(authorisationMethodOf({ body: { biometricAuthorization: "b", pin: "1234" } })).toBe("biometric");
  });

  it("defaults to pin rather than to unknown", () => {
    expect(authorisationMethodOf({ body: {} })).toBe("pin");
    expect(authorisationMethodOf({})).toBe("pin");
    expect(authorisationMethodOf(undefined)).toBe("pin");
  });

  it("ignores an empty nonce, which is not an authorisation", () => {
    expect(authorisationMethodOf({ body: { biometricAuthorization: "" } })).toBe("pin");
  });
});
