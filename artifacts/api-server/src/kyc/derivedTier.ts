/**
 * The KYC tier a row's verification flags justify. A flag may only raise a tier when
 * `identity_status = 'VERIFIED'`; `SIMULATED`, `PENDING`, `RECOVERING` and `FAILED` justify nothing.
 * This is a net for a missed tier write on read paths and never lowers a tier, because a demotion
 * is a compliance decision.
 */

/** The only identity state that may raise a tier. An allowlist, so unknown states fail closed. */
export const IDENTITY_VERIFIED = "VERIFIED";

export interface DerivableTierRow {
  kycTier: number | null | undefined;
  bvnVerified: boolean | null | undefined;
  ninVerified: boolean | null | undefined;
  identityStatus: string | null | undefined;
}

/**
 * The tier this row should hold. Never returns less than the current tier: tier 3 has no flag of
 * its own, and a wrongly granted tier is corrected by a person, not by a read path.
 */
export function derivedKycTier(row: DerivableTierRow): number {
  const current = Number(row.kycTier ?? 0);

  // Without this, a SIMULATED row is promoted and any manual correction is undone on the next read.
  if (row.identityStatus !== IDENTITY_VERIFIED) return current;

  let tier = current;
  if (row.bvnVerified && tier < 1) tier = 1;
  if (row.ninVerified && tier < 2) tier = 2;
  return tier;
}

/** Whether this row needs correcting, so a caller can skip a no-op UPDATE. */
export function tierNeedsCorrection(row: DerivableTierRow): boolean {
  return derivedKycTier(row) !== Number(row.kycTier ?? 0);
}
