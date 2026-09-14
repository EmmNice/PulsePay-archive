/**
 * The tier a row's own verification flags justify — and, more importantly, when they justify
 * nothing.
 *
 * ## What this replaced
 *
 * Two endpoints — `GET /api/auth/user` and `GET /api/kyc/status` — carried an identical
 * "auto-correct tier mismatch" block:
 *
 *     if (user.bvnVerified && correctedTier < 1) correctedTier = 1;
 *     if (user.ninVerified && correctedTier < 2) correctedTier = 2;
 *
 * The intent was a safety net for a tier write that got missed. The effect was a promotion path
 * with no verification behind it, on the two routes a customer hits most often.
 *
 * Neither block looked at `identity_status`. So a row marked `SIMULATED` — meaning *nothing ever
 * checked this identity* — was promoted exactly as eagerly as a row the provider had verified.
 * And because these run on ordinary reads, they were also an undo button on any correction: set a
 * wrongly-granted tier back to 1, and the customer's next screen load put it back.
 *
 * ## The rule now
 *
 * A flag may only raise a tier when something actually verified the identity behind it. That is
 * what `identity_status = 'VERIFIED'` means; every other value is either an unfinished process
 * (`PENDING`, `RECOVERING`), a failure (`FAILED`), or an explicit record that no verification
 * happened (`SIMULATED`).
 *
 * This is still only a net for a missed write, and it still cannot lower a tier — a demotion is a
 * compliance decision, not something a GET should do on the way past.
 */

/**
 * The only identity state that may justify raising a tier.
 *
 * A single value rather than a blocklist of the others: a status nobody has taught this function
 * about must fail closed. A new provider state added later would otherwise be silently treated as
 * a verification.
 */
export const IDENTITY_VERIFIED = "VERIFIED";

export interface DerivableTierRow {
  kycTier: number | null | undefined;
  bvnVerified: boolean | null | undefined;
  ninVerified: boolean | null | undefined;
  identityStatus: string | null | undefined;
}

/**
 * The tier this row should hold, given what has genuinely been verified.
 *
 * Returns the tier unchanged unless a flag justifies raising it. Never returns less than the
 * current tier: a tier-3 customer is not demoted because tier 3 has no boolean flag of its own,
 * and a wrongly-granted tier is corrected by a person with the evidence in front of them, not by
 * a read path.
 */
export function derivedKycTier(row: DerivableTierRow): number {
  const current = Number(row.kycTier ?? 0);

  /*
   * The gate. Without it, `SIMULATED` — a row that records that no verification took place — is
   * promoted just as readily as a verified one, and any correction of such a row is reverted by
   * the customer's next request.
   */
  if (row.identityStatus !== IDENTITY_VERIFIED) return current;

  let tier = current;
  if (row.bvnVerified && tier < 1) tier = 1;
  if (row.ninVerified && tier < 2) tier = 2;
  return tier;
}

/** Does this row need correcting? Separate so a caller can skip a pointless UPDATE. */
export function tierNeedsCorrection(row: DerivableTierRow): boolean {
  return derivedKycTier(row) !== Number(row.kycTier ?? 0);
}
