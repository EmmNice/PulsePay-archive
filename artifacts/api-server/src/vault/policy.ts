/**
 * Vault policy — SINGLE SOURCE OF TRUTH for the early-break penalty.
 *
 * The 2.5% figure was previously written out in three unrelated places:
 *   - storage.ts withdrawFromVault      (the rate actually charged)
 *   - ai/prompts/general.ts, twice      (the rate quoted to customers)
 *
 * Those cannot be allowed to drift: the assistant telling a customer 2.5% while
 * the ledger deducts something else is a mis-selling problem, not a typo. The
 * prompts now interpolate `VAULT_EARLY_BREAK_PENALTY_LABEL`, so changing the rate
 * changes both what is charged and what is quoted.
 *
 * The rate itself is deliberately unchanged from what production already charges.
 */

/** Fraction of the saved principal withheld when a locked vault is broken early. */
export const VAULT_EARLY_BREAK_PENALTY_RATE = 0.025;

/** Human-readable rate, for customer copy and AI prompts. "2.5%" */
export const VAULT_EARLY_BREAK_PENALTY_LABEL = `${(VAULT_EARLY_BREAK_PENALTY_RATE * 100)
  .toFixed(2)
  .replace(/\.?0+$/, "")}%`;

export interface VaultBreakQuote {
  /** Principal currently held in the vault. */
  saved: number;
  /** Amount withheld as an early-break penalty. 0 when not breaking early. */
  penalty: number;
  /** What actually reaches the wallet: saved - penalty. */
  payout: number;
  /** True when the lock is still in force, i.e. the penalty applies. */
  isEarlyBreak: boolean;
  /** The rate applied, so callers never restate it. */
  penaltyRate: number;
  /** When the lock expires, if it is locked. */
  lockUntil: Date | null;
}

/**
 * Compute the outcome of withdrawing from a vault.
 *
 * Pure: the withdrawal path and the preview endpoint both call this, so the
 * figure a customer is shown before confirming is computed by the same code that
 * later moves the money. A preview derived from a second, parallel calculation
 * would be free to disagree with the charge, which is precisely the trust
 * problem a preview is meant to solve.
 */
export function quoteVaultBreak(input: {
  savedAmount: string | number;
  isLocked: boolean | null;
  lockUntil: Date | string | null;
  now?: Date;
}): VaultBreakQuote {
  const now = input.now ?? new Date();
  const saved = round2(
    typeof input.savedAmount === "string" ? parseFloat(input.savedAmount) : input.savedAmount,
  );
  const lockUntil = input.lockUntil ? new Date(input.lockUntil) : null;
  const isEarlyBreak = Boolean(input.isLocked && lockUntil && now < lockUntil);

  const penalty = isEarlyBreak ? round2(saved * VAULT_EARLY_BREAK_PENALTY_RATE) : 0;
  const payout = round2(saved - penalty);

  return {
    saved,
    penalty,
    payout,
    isEarlyBreak,
    penaltyRate: VAULT_EARLY_BREAK_PENALTY_RATE,
    lockUntil,
  };
}

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return parseFloat(n.toFixed(2));
}

/**
 * The ledger note for the penalty line.
 *
 * The customer's statement used to contain a single row for the NET payout, so a
 * ₦10,000 vault produced a ₦9,750 "Vault withdrawal" credit and nothing at all
 * explaining the missing ₦250. The penalty is now its own ledger line with this
 * note, and the withdrawal line credits the gross amount.
 *
 * Takes the vault name only. It used to also take the whole `VaultBreakQuote` and read nothing
 * from it — the rate in the text comes from the module constant — which made it look as though
 * the note were quote-specific and forced the settlement path to fabricate a quote object it
 * had no other use for.
 */
export function penaltyNote(vaultName: string): string {
  return `Early-break penalty (${VAULT_EARLY_BREAK_PENALTY_LABEL}) on vault: ${vaultName}`;
}
