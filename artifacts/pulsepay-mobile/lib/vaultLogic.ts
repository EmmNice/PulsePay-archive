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
