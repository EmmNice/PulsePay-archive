/**
 * Card status normalisation.
 *
 * Our DB stores exactly three card states: active | frozen | terminated.
 * The provider is not obliged to use those words, and the adapter previously did
 * a bare `raw.status as VirtualCardStatus` cast — so any string the issuer sent
 * (ACTIVE, BLOCKED, INACTIVE, SUSPENDED, canceled…) flowed unchecked into a
 * column with no enum or CHECK constraint behind it.
 *
 * This maps provider vocabulary onto ours explicitly and returns null for
 * anything unrecognised, so callers can log and ignore rather than corrupt state.
 */

export type CardStatus = "active" | "frozen" | "terminated";

const ACTIVE = new Set([
  "active", "activated", "live", "enabled", "unblocked", "ok", "normal",
]);

const FROZEN = new Set([
  "frozen", "blocked", "block", "suspended", "locked", "paused", "inactive", "disabled",
]);

const TERMINATED = new Set([
  "terminated", "cancelled", "canceled", "closed", "deleted", "destroyed",
  "expired", "revoked", "voided",
]);

/**
 * Map a provider status string onto our vocabulary.
 * Returns null when the value is unknown — never guess.
 */
export function normalizeProviderCardStatus(raw: unknown): CardStatus | null {
  if (typeof raw !== "string") return null;
  // Strip every separator rather than converting them, so "un-blocked",
  // "un blocked" and "unblocked" all match. An earlier version mapped
  // separators to "_", which left hyphenated provider vocabulary unrecognised.
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (ACTIVE.has(s)) return "active";
  if (FROZEN.has(s)) return "frozen";
  if (TERMINATED.has(s)) return "terminated";
  return null;
}

/**
 * Whether a local status may transition to `next`.
 *
 * Termination is final: the issuer has DELETEd the card, so nothing may move a
 * terminated card back to active or frozen. This is the invariant that stops a
 * dead card being presented to a customer as usable.
 */
export function canTransition(current: string, next: CardStatus): boolean {
  if (current === "terminated") return next === "terminated";
  return true;
}

/** Card states in which the card can still be used for payments. */
export function isUsable(status: string): boolean {
  return status === "active";
}
