export const VAULT_EARLY_BREAK_PENALTY_RATE = 0.025;

export const VAULT_EARLY_BREAK_PENALTY_LABEL = `${(VAULT_EARLY_BREAK_PENALTY_RATE * 100)
  .toFixed(2)
  .replace(/\.?0+$/, "")}%`;

export interface VaultBreakQuote {
  saved: number;
  penalty: number;
  payout: number;
  isEarlyBreak: boolean;
  penaltyRate: number;
  lockUntil: Date | null;
}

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

export function penaltyNote(vaultName: string): string {
  return `Early-break penalty (${VAULT_EARLY_BREAK_PENALTY_LABEL}) on vault: ${vaultName}`;
}

export const VAULT_MAX_LOCK_DAYS = 365;

export function readLockDays(raw: unknown): { days: number } | { error: string } {
  if (raw === undefined || raw === null || raw === "") return { days: 0 };

  if (typeof raw !== "number" && typeof raw !== "string") {
    return { error: "Choose how long to lock this vault for." };
  }

  const days = typeof raw === "number" ? raw : Number(raw.trim());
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
