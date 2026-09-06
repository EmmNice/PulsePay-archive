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


/**
 * The longest a customer may lock savings away.
 * ─────────────────────────────────────────────────────────────────────────────
 * A year. Long enough for every horizon the product offers — the presets stop at 180 days — and
 * short enough that a mistake is survivable.
 *
 * The ceiling has to exist because a custom date picker means `lockDays` is no longer drawn from a
 * fixed list of four. `POST /api/vault/create` computed `Date.now() + lockDays * 86400000` on
 * whatever arrived in the body, with no validation at all: `lockDays: 1000000` produced a real,
 * storable date in the year 4700, and the money behind it could only be retrieved by paying the
 * 2.5% early-break penalty. Vaults pay no interest, so there is no upside to weigh against that.
 *
 * Mirrored by `VAULT_MAX_LOCK_DAYS` in pulsepay-mobile/lib/vaultLogic.ts, which caps the picker,
 * the same way `EARLY_BREAK_RATE_COPY` there mirrors the penalty label above. The client cap is a
 * courtesy; this one is the rule.
 */
export const VAULT_MAX_LOCK_DAYS = 365;

/**
 * Read a lock period off a request body.
 *
 * Returns days on success and a customer-facing sentence on failure, rather than throwing or
 * coercing. The previous behaviour of the create route was to coerce, and each coercion lost
 * something:
 *
 *   `"30"`        `> 0` is true for a numeric string, so it locked — by luck, not intent.
 *   `"soon"`      `> 0` is false, so the vault was created UNLOCKED and the customer was told
 *                 nothing. They chose a commitment and silently did not get one.
 *   `30.5`        a fractional day, stored as a lock expiring at an arbitrary time of day.
 *   `-30`         `> 0` is false, so unlocked. Same silent downgrade as `"soon"`.
 *   `1e9`         a lock until the year 4700, behind a 2.5% penalty.
 *
 * Absent is NOT an error: it means flexible, which is a real product and what every vault created
 * before `lockDays` was wired up actually is.
 */
export function readLockDays(raw: unknown): { days: number } | { error: string } {
  if (raw === undefined || raw === null || raw === "") return { days: 0 };

  /*
   * Only a number or a string is a period. Checked before stringifying, because `String([])` is
   * `""` and `Number("")` is 0 — so an array arriving where a number belongs would have been read
   * as "flexible" and the vault created unlocked, which is the silent downgrade this whole function
   * exists to stop. A body shape we do not understand must not be half-understood.
   */
  if (typeof raw !== "number" && typeof raw !== "string") {
    return { error: "Choose how long to lock this vault for." };
  }

  // `Number` rather than `parseInt`, so "30abc" is rejected instead of becoming 30.
  const days = typeof raw === "number" ? raw : Number(raw.trim());
  // A string of only whitespace reaches here as 0 via `Number("")`; that is not a stated choice.
  if (typeof raw === "string" && raw.trim() === "") return { days: 0 };
  if (!Number.isFinite(days)) {
    return { error: "Choose how long to lock this vault for." };
  }
  if (!Number.isInteger(days)) {
    return { error: "A lock period has to be a whole number of days." };
  }
  if (days < 0) {
    return { error: "A lock period cannot be negative." };
  }
  if (days > VAULT_MAX_LOCK_DAYS) {
    return {
      error: `A vault can be locked for up to ${VAULT_MAX_LOCK_DAYS} days. Choose an earlier date.`,
    };
  }
  return { days };
}
