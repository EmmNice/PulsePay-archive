import crypto from "crypto";

/**
 * Customer-quotable case references.
 *
 * Format: PP-XXXXXX, six digits. Deliberately not the primary key: a sequential
 * public reference tells anyone who files two tickets how many cases the platform
 * has, and lets them guess their neighbour's reference. Random within a fixed
 * width keeps it short enough to read down a phone line while carrying no
 * information about volume.
 *
 * Collisions are handled by the caller retrying against the unique constraint —
 * with a million values and a support queue measured in thousands, a retry is
 * rare and cheap, and a database constraint is the only guarantee that survives
 * two API replicas generating a reference at the same moment.
 */
const REFERENCE_DIGITS = 6;

export function generateTicketReference(): string {
  const max = 10 ** REFERENCE_DIGITS;
  // crypto rather than Math.random: a guessable reference is a way to probe for
  // other customers' cases if an authorisation check is ever weakened.
  const value = crypto.randomInt(0, max);
  return `PP-${String(value).padStart(REFERENCE_DIGITS, "0")}`;
}

/** Accepts "PP-102394", "pp-102394" or "102394" and normalises. */
export function normaliseTicketReference(input: string): string | null {
  const trimmed = String(input ?? "").trim().toUpperCase();
  if (!trimmed) return null;
  const withPrefix = trimmed.startsWith("PP-") ? trimmed : `PP-${trimmed}`;
  return /^PP-\d{4,10}$/.test(withPrefix) ? withPrefix : null;
}
