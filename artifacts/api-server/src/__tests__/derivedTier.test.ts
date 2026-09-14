/**
 * The read-path tier "auto-correct", and the promotion it must no longer perform.
 *
 * Production had two customers on tier 2 with `identity_status = 'SIMULATED'` — a value that
 * exists precisely to record that nothing verified the identity. Both `GET /api/auth/user` and
 * `GET /api/kyc/status` would promote such a row on sight, which also made every one of them
 * un-correctable: set the tier back and the customer's next screen load restored it.
 */
import { describe, it, expect } from "vitest";
import { derivedKycTier, tierNeedsCorrection } from "../kyc/derivedTier";

const verified = (over: Record<string, unknown> = {}) => ({
  kycTier: 1,
  bvnVerified: true,
  ninVerified: false,
  identityStatus: "VERIFIED",
  ...over,
});

describe("a flag only counts when something verified it", () => {
  it("refuses to promote a SIMULATED row", () => {
    /*
     * The regression. `SIMULATED` means no provider ever checked this identity, so the NIN flag
     * beside it is not evidence of anything.
     */
    const row = { kycTier: 1, bvnVerified: true, ninVerified: true, identityStatus: "SIMULATED" };
    expect(derivedKycTier(row)).toBe(1);
    expect(tierNeedsCorrection(row)).toBe(false);
  });

  it("does not undo a correction on the next request", () => {
    /*
     * The reason the bug was self-healing in the wrong direction. A wrongly granted tier 2 is set
     * back to 1 by an operator; the customer's next GET must leave it at 1.
     */
    const repaired = { kycTier: 1, bvnVerified: true, ninVerified: true, identityStatus: "SIMULATED" };
    expect(derivedKycTier(repaired)).toBe(1);
  });

  it("refuses an unfinished or failed verification", () => {
    for (const status of ["PENDING", "RECOVERING", "FAILED", null, undefined, ""]) {
      const row = { kycTier: 1, bvnVerified: true, ninVerified: true, identityStatus: status as any };
      expect(derivedKycTier(row), `promoted on identityStatus=${String(status)}`).toBe(1);
    }
  });

  it("fails closed on a status nobody has taught it about", () => {
    /*
     * A single allowed value rather than a blocklist, so a state a provider adds later is not
     * silently treated as a verification.
     */
    expect(derivedKycTier({ kycTier: 1, bvnVerified: true, ninVerified: true, identityStatus: "REVIEWING" })).toBe(1);
  });
});

describe("it still nets a genuinely missed write", () => {
  it("raises tier 0 to 1 on a verified BVN", () => {
    expect(derivedKycTier(verified({ kycTier: 0 }))).toBe(1);
  });

  it("raises tier 1 to 2 on a verified NIN", () => {
    expect(derivedKycTier(verified({ kycTier: 1, ninVerified: true }))).toBe(2);
  });

  it("leaves a correct row alone, so no pointless UPDATE is issued", () => {
    const row = verified({ kycTier: 2, ninVerified: true });
    expect(derivedKycTier(row)).toBe(2);
    expect(tierNeedsCorrection(row)).toBe(false);
  });
});

describe("it never lowers a tier", () => {
  it("leaves tier 3 alone, which has no flag of its own", () => {
    /*
     * Tier 3 is address verification reviewed by a human — there is no boolean for it, so deriving
     * downwards would strip it from every customer who has it.
     */
    expect(derivedKycTier(verified({ kycTier: 3, ninVerified: true }))).toBe(3);
  });

  it("does not demote a tier 2 whose NIN flag is missing", () => {
    /*
     * A demotion is a compliance decision made by a person with the evidence, not something a
     * read path does on the way past.
     */
    expect(derivedKycTier(verified({ kycTier: 2, ninVerified: false }))).toBe(2);
  });

  it("treats a null tier as 0 rather than throwing", () => {
    expect(derivedKycTier(verified({ kycTier: null, bvnVerified: true }))).toBe(1);
    expect(derivedKycTier({ kycTier: null, bvnVerified: false, ninVerified: false, identityStatus: "VERIFIED" })).toBe(0);
  });
});
