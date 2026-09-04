import type { Vault } from './types';

/**
 * Normalising a vault row from the API into the shape this app renders.
 *
 * ## The bug this exists for
 *
 * `GET /api/vault` and `GET /api/vault/:id` return the raw database row, so the money
 * fields arrive as `savedAmount` and `targetAmount` — **strings**, because they are
 * numerics in Postgres and `pg` does not coerce those. Every mobile screen reads
 * `vault.balance` and `vault.target`, which do not exist on that payload, so
 * `formatNaira(undefined)` rendered **₦0.00** everywhere and the progress bar sat at
 * 0%.
 *
 * That is the reported "the vault is debiting but it's not updating there". The money
 * was moving correctly the whole time — the wallet was debited and `saved_amount` was
 * incremented in the same transaction — the screen was simply reading fields that were
 * never sent, so a real balance was displayed as nothing.
 *
 * ## Why this is fixed here and not on the server
 *
 * The obvious fix is to rename the fields in the API response. It cannot be done:
 * `pulsepay-web`'s Vault page reads `savedAmount` and `targetAmount` directly, so
 * changing the payload would silently zero the vault on web instead — the same bug,
 * moved. Adding duplicate aliases to the response would leave two names for one value
 * and no rule about which is authoritative.
 *
 * So the client that has its own shape converts at the boundary, which is where a
 * mapping belongs. Pure and separate from the screens so it can be unit-tested.
 */

/** Exactly what the API sends: a `vault_savings` row. Numerics arrive as strings. */
export interface RawVault {
  id: number;
  name: string;
  savedAmount?: string | number | null;
  targetAmount?: string | number | null;
  isLocked?: boolean | null;
  isBroken?: boolean | null;
  isCompleted?: boolean | null;
  lockUntil?: string | null;
  createdAt?: string | null;
  currency?: string | null;
  /*
   * Tolerated so a server that DOES start sending the client-shaped names keeps
   * working rather than regressing to zero — see `num()` preferring whichever is
   * present.
   */
  balance?: string | number | null;
  target?: string | number | null;
}

/**
 * A money field, however it arrives.
 *
 * Strings (`"1500.00"`), numbers, `null` and `undefined` all occur: the first from
 * Postgres numerics, the second if a caller has already parsed, the last two from a
 * column that has never been written. Anything unparseable becomes 0 rather than
 * `NaN`, because `NaN` formats as "₦NaN" on screen and a zero is at least honest
 * about being unknown.
 */
function num(...candidates: Array<string | number | null | undefined>): number {
  for (const value of candidates) {
    if (value === null || value === undefined || value === '') continue;
    const parsed = typeof value === 'number' ? value : parseFloat(String(value));
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/**
 * The status the UI reasons about.
 *
 * Derived rather than sent: the row carries three independent booleans and the screens
 * want one word. Order matters — a broken vault that also reached its target is
 * broken, because that is the state that determines what a customer can still do.
 */
export function vaultStatus(raw: Pick<RawVault, 'isBroken' | 'isCompleted' | 'isLocked'>): string {
  if (raw.isBroken) return 'broken';
  if (raw.isCompleted) return 'completed';
  if (raw.isLocked) return 'locked';
  return 'active';
}

/** One vault, in the shape the app's components expect. */
export function toVault(raw: RawVault): Vault {
  return {
    id: raw.id,
    name: raw.name,
    // `balance`/`target` first so a future server-side rename is a no-op here.
    balance: num(raw.balance, raw.savedAmount),
    target: num(raw.target, raw.targetAmount),
    currency: raw.currency ?? 'NGN',
    status: vaultStatus(raw),
    createdAt: raw.createdAt ?? undefined,
  };
}

/** A list of vaults, tolerating a non-array payload rather than throwing. */
export function toVaults(raw: unknown): Vault[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r) => r && typeof r === 'object').map((r) => toVault(r as RawVault));
}

/**
 * The lock periods a customer can pick, in days.
 *
 * Here rather than in the create screen because the same list has to be presented identically on
 * web, and because `days` is what `POST /api/vault/create` takes — a screen that offers "3
 * months" has to turn that into a number somewhere, and doing it inline is how the two apps
 * ended up offering different products.
 *
 * `0` is flexible, and it is a real option rather than the absence of one: an unlocked vault
 * still separates savings from spendable balance, it just carries no penalty.
 */
export const LOCK_OPTIONS: ReadonlyArray<{ days: number; short: string; label: string }> = [
  { days: 0, short: 'Flexible', label: 'Flexible (no lock)' },
  { days: 30, short: '30 days', label: '30 days (1 month)' },
  { days: 90, short: '90 days', label: '90 days (3 months)' },
  { days: 180, short: '180 days', label: '180 days (6 months)' },
];

/**
 * Early-break rate for STATIC COPY ONLY.
 *
 * The server is authoritative: every figure a customer actually confirms comes from
 * `GET /api/vault/:id/withdraw-preview`, computed by the same function that performs the charge.
 * This exists so the create screen's explainer is not a second independent copy of the number,
 * and must never be used to compute a payout.
 *
 * Mirrors `VAULT_EARLY_BREAK_PENALTY_LABEL` in api-server/src/vault/policy.ts and
 * `EARLY_BREAK_RATE_COPY` in pulsepay-web/src/pages/Vault.tsx.
 */
export const EARLY_BREAK_RATE_COPY = '2.5%';

/*
 * ── Withdrawals in flight ────────────────────────────────────────────────────
 *
 * A vault withdrawal no longer credits the wallet immediately. It takes the principal out of
 * the vault and holds it for thirty minutes, during which the customer can cancel. So for that
 * window the vault reads ₦0.00 and nothing in the wallet accounts for the difference — which
 * looks EXACTLY like the stale-balance bug this app used to have, only inverted, unless the
 * screen says where the money is.
 *
 * `GET /api/vault/payouts` is what says so, and every figure in this shape is computed
 * server-side. `cancellable` and `minutesRemaining` in particular: deriving them here from
 * `availableAt` and the device clock would show a Cancel button the server will refuse (phone
 * clock behind) or hide one that would have worked (phone clock ahead), and the second of those
 * costs the customer their principal in the one scenario the hold exists for.
 */

/** A payout as `GET /api/vault/payouts` sends it. Already numeric — the server parses. */
export interface RawVaultPayout {
  id: number;
  vaultId: number;
  vaultName?: string | null;
  gross?: number | string | null;
  penalty?: number | string | null;
  net?: number | string | null;
  status?: string | null;
  requestedAt?: string | null;
  availableAt?: string | null;
  holdMinutes?: number | null;
  minutesRemaining?: number | null;
  cancellable?: boolean | null;
}

/** One in-flight or historical withdrawal, in the shape the screens render. */
export interface VaultPayout {
  id: number;
  vaultId: number;
  vaultName: string;
  /** Taken from the vault. What cancelling would restore. */
  gross: number;
  penalty: number;
  /** What will land in the wallet. */
  net: number;
  status: 'pending' | 'credited' | 'cancelled' | 'failed';
  availableAt?: string;
  holdMinutes: number;
  minutesRemaining: number;
  cancellable: boolean;
}

const PAYOUT_STATUSES = ['pending', 'credited', 'cancelled', 'failed'] as const;

export function toVaultPayout(raw: RawVaultPayout): VaultPayout {
  const status = PAYOUT_STATUSES.includes(raw.status as any)
    ? (raw.status as VaultPayout['status'])
    // An unrecognised status is NOT treated as pending. Pending is the only one that renders a
    // Cancel button and a countdown, so guessing it would offer to cancel something we do not
    // understand — and 'failed' is the state that at least reads as "talk to us".
    : 'failed';
  return {
    id: raw.id,
    vaultId: raw.vaultId,
    vaultName: raw.vaultName ?? 'your vault',
    gross: num(raw.gross),
    penalty: num(raw.penalty),
    net: num(raw.net),
    status,
    availableAt: raw.availableAt ?? undefined,
    holdMinutes: num(raw.holdMinutes) || 30,
    minutesRemaining: num(raw.minutesRemaining),
    /*
     * Only ever true when the SERVER said so AND the row is pending. The client never decides
     * this for itself — see the note above.
     */
    cancellable: Boolean(raw.cancellable) && status === 'pending',
  };
}

export function toVaultPayouts(raw: unknown): VaultPayout[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r) => r && typeof r === 'object').map((r) => toVaultPayout(r as RawVaultPayout));
}

/** Just the ones still in flight — what the vault screens surface. */
export function pendingPayouts(payouts: VaultPayout[]): VaultPayout[] {
  return payouts.filter((p) => p.status === 'pending');
}

/** The payout in flight for one vault, if any. */
export function pendingPayoutFor(payouts: VaultPayout[], vaultId: number): VaultPayout | undefined {
  return pendingPayouts(payouts).find((p) => p.vaultId === vaultId);
}

/**
 * Re-status the vaults that have a withdrawal in flight.
 *
 * `vaultStatus()` can only see the row's own booleans, and a vault mid-withdrawal looks exactly
 * like one that has already been paid out: `is_broken = true`, `saved_amount = 0`. Those are two
 * completely different things to a customer — one is finished, the other is thirty minutes from
 * finishing and can still be stopped — so the distinction has to come from the payout list.
 *
 * Pure, and applied at the boundary rather than inside the components, so both the list and the
 * detail screen show the same word without either of them owning the rule.
 */
export function withPendingPayouts(vaults: Vault[], payouts: VaultPayout[]): Vault[] {
  const pending = pendingPayouts(payouts);
  if (pending.length === 0) return vaults;
  const byVault = new Set(pending.map((p) => p.vaultId));
  return vaults.map((v) => (byVault.has(v.id) ? { ...v, status: 'withdrawing' } : v));
}

/**
 * The countdown line.
 *
 * Reads from the server's `minutesRemaining`, which is already floored at zero and rounded up so
 * it never says "0 minutes" while money is still held. Zero means the hold has expired and
 * settlement has simply not run yet — the money has NOT arrived, so the copy must not imply it
 * has.
 */
export function payoutEtaLabel(payout: Pick<VaultPayout, 'minutesRemaining'>): string {
  const mins = payout.minutesRemaining;
  if (mins <= 0) return 'Arriving now';
  if (mins === 1) return 'Arriving in about 1 minute';
  return `Arriving in about ${mins} minutes`;
}

/**
 * How far along a vault is, as a percentage, clamped to 0–100.
 *
 * A zero target would divide by zero and render `Infinity%`; a vault whose saved
 * amount exceeds its target (interest, or a target lowered afterwards) should read as
 * complete rather than 143%.
 */
export function vaultProgress(vault: Pick<Vault, 'balance' | 'target'>): number {
  if (!vault.target || vault.target <= 0) return 0;
  return Math.max(0, Math.min(100, (vault.balance / vault.target) * 100));
}
