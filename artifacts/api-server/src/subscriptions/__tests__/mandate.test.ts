/**
 * The mandate — the ceiling that makes live re-pricing safe.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Two requirements meet in this module and they pull against each other:
 *
 *   "fetch live pricing dynamically at execution time"  — so a tariff rise does not break renewals
 *   "authorise once, then let the cron debit unattended" — so the customer is not asked every cycle
 *
 * Together, unguarded, they say: *a background job may debit a customer's wallet for whatever a
 * third party's catalogue returns.* A provider pricing error, a corrupted response or a units
 * mix-up then becomes a real debit that nobody authorised and nobody was present to refuse.
 *
 * The ceiling is what makes the pair safe, so these tests are about the boundary rather than the
 * happy path: what is refused, and what is grandfathered.
 */
import { describe, expect, it } from "vitest";
import {
  MANDATE_MIN_HEADROOM_NGN,
  authorisationMethodOf,
  authorisedCeilingFor,
  checkMandate,
} from "../mandate";

describe("what the customer authorised", () => {
  it("leaves headroom over the amount, so a ₦1 tariff move does not need re-authorising", () => {
    /*
     * A ceiling equal to the amount would defeat the re-pricing requirement outright: the first
     * time a provider moved a price by a naira, or the first time the convenience fee applied, the
     * charge would exceed the mandate and every customer would be asked to confirm again.
     */
    expect(authorisedCeilingFor(1000)).toBeGreaterThan(1000);
  });

  it("clears the convenience fee even on a small subscription", () => {
    /*
     * The fee is up to ₦200 on utility bills and is added at execution time. A purely
     * proportional headroom would be ₦10 on a ₦100 subscription — less than the fee — so every
     * small fee-bearing subscription would refuse itself on its first automated cycle.
     */
    expect(authorisedCeilingFor(100)).toBeGreaterThanOrEqual(100 + MANDATE_MIN_HEADROOM_NGN);
  });

  it("stays proportional on a large one, rather than a flat allowance", () => {
    // ₦300 of headroom on a ₦500,000 subscription would be no headroom at all in practice.
    expect(authorisedCeilingFor(500_000)).toBeGreaterThan(500_000 + MANDATE_MIN_HEADROOM_NGN);
  });

  it("is bounded — an order-of-magnitude price error is nowhere near allowed", () => {
    /*
     * The failure this whole mechanism exists to prevent. Headroom must absorb a tariff change and
     * never a catalogue returning kobo as naira.
     */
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
  const ceiling = authorisedCeilingFor(1000); // 1000 + max(100, 300) = 1300

  it("allows the price the customer signed up for", () => {
    expect(checkMandate({ amount: 1000, storedAmount: 1000, authorisedMaxAmount: ceiling }).ok).toBe(true);
  });

  it("allows a rise within the ceiling", () => {
    expect(checkMandate({ amount: 1200, storedAmount: 1000, authorisedMaxAmount: ceiling }).ok).toBe(true);
  });

  it("REFUSES a rise beyond the ceiling", () => {
    const result = checkMandate({ amount: 1400, storedAmount: 1000, authorisedMaxAmount: ceiling });
    expect(result.ok).toBe(false);
    // The reason ends up on the attempt row and in the notification, so it has to be readable.
    expect(result.reason).toMatch(/confirm/i);
  });

  it("always allows a price that has FALLEN", () => {
    /*
     * No further permission is needed to debit LESS than the customer agreed to, so this must hold
     * even with no ceiling recorded at all.
     */
    expect(checkMandate({ amount: 400, storedAmount: 1000, authorisedMaxAmount: null }).ok).toBe(true);
  });

  it("grandfathers a legacy row at its stored amount", () => {
    /*
     * Every subscription created before mandates existed has a null ceiling. Refusing them would
     * break live customers' standing orders for a schema change they had no part in, so they keep
     * billing exactly as they did.
     */
    expect(checkMandate({ amount: 1000, storedAmount: 1000, authorisedMaxAmount: null }).ok).toBe(true);
  });

  it("but NEVER re-prices a legacy row upward", () => {
    /*
     * The asymmetry is the whole point. No ceiling was ever consented to on these rows, so
     * inventing one — or charging past the stored figure without one — would be manufacturing
     * consent that was never given.
     */
    const result = checkMandate({ amount: 1001, storedAmount: 1000, authorisedMaxAmount: null });
    expect(result.ok).toBe(false);
    expect(result.ceiling).toBeNull();
  });

  it("reads a ceiling stored as a numeric string, as the database returns it", () => {
    // `numeric(12,2)` comes back as a string from pg; treating it as a number would compare
    // "1300.00" against 1200 as strings and get the wrong answer.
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
    /*
     * This is dispute evidence. "Authorised with Face ID on their enrolled device" and "someone
     * typed the PIN" are different claims, and the nonce is single-use and gone by the time the
     * handler runs — so this is the only place the distinction survives.
     */
    expect(authorisationMethodOf({ body: { webauthnAuthorization: "nonce" } })).toBe("webauthn");
    expect(authorisationMethodOf({ body: { biometricAuthorization: "nonce" } })).toBe("biometric");
    expect(authorisationMethodOf({ body: { pin: "1234" } })).toBe("pin");
  });

  it("follows the gate's own precedence when more than one is present", () => {
    // `checkPinForDebit` returns early on a WebAuthn grant, then a biometric one, then compares
    // the PIN — so a request carrying several is recorded as whichever would have been accepted.
    expect(
      authorisationMethodOf({ body: { webauthnAuthorization: "a", biometricAuthorization: "b", pin: "1234" } }),
    ).toBe("webauthn");
    expect(authorisationMethodOf({ body: { biometricAuthorization: "b", pin: "1234" } })).toBe("biometric");
  });

  it("defaults to pin rather than to unknown", () => {
    /*
     * The route is behind `requirePinForDebit`, so reaching the handler means one of the three was
     * satisfied. Recording "unknown" for the ordinary case would make the column useless exactly
     * when it is most often needed.
     */
    expect(authorisationMethodOf({ body: {} })).toBe("pin");
    expect(authorisationMethodOf({})).toBe("pin");
    expect(authorisationMethodOf(undefined)).toBe("pin");
  });

  it("ignores an empty nonce, which is not an authorisation", () => {
    expect(authorisationMethodOf({ body: { biometricAuthorization: "" } })).toBe("pin");
  });
});
