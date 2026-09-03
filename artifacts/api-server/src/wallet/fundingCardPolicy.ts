/**
 * Pure decisions about a saved funding card. No database, no provider, no environment.
 *
 * Split from `fundingCards.ts` for the same reason `subscriptions/policy.ts` is split from
 * `subscriptions/engine.ts`: the rules are worth testing on their own, and importing the
 * store to reach them drags in `db.ts`, which throws without `DATABASE_URL`. A pure
 * function that cannot be called in a unit test is a pure function nobody checks.
 */
import crypto from "node:crypto";

/**
 * SHA-256 of a gateway token, for deduplication.
 *
 * A digest rather than the token itself because this value goes into a unique index, and an
 * index is a second on-disk copy of whatever you put in it with its own access path. The
 * digest dedupes exactly — same card, same merchant, same handle, same hash — while being
 * useless to anyone who obtains it.
 */
export function tokenFingerprint(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Whether a provider-reported expiry has passed.
 *
 * ## Two decisions worth stating
 *
 * **A card is valid through the END of its expiry month.** 06/2026 means good until 30
 * June, not until 1 June. Getting this wrong retires a working card up to a month early,
 * silently — the customer just finds it gone from the picker.
 *
 * **An unparseable expiry is NOT expired.** The direction of that failure is deliberate:
 * the provider declining a charge is a reliable signal, our parsing of a field whose format
 * they have changed before is not. Being wrong this way costs one declined charge; being
 * wrong the other way removes a card the customer is still using, for a reason they cannot
 * see and we cannot explain.
 */
export function isExpired(
  expMonth: string | null | undefined,
  expYear: string | null | undefined,
  now = new Date(),
): boolean {
  const m = Number(String(expMonth ?? "").trim());
  const rawY = String(expYear ?? "").trim();
  if (!Number.isInteger(m) || m < 1 || m > 12 || !rawY) return false;

  let y = Number(rawY);
  if (!Number.isInteger(y)) return false;
  // Providers send both "26" and "2026".
  if (rawY.length <= 2) y += 2000;
  if (y < 2000 || y > 2100) return false;

  /*
   * The last instant of the expiry month. `Date.UTC(y, m, 1)` is the first of the FOLLOWING
   * month — months are zero-indexed, so passing the 1-indexed month overshoots by one on
   * purpose — and one millisecond before it is the end of the expiry month. This also
   * handles December without special-casing: Date.UTC(2026, 12, 1) is 1 Jan 2027.
   */
  const endOfMonth = new Date(Date.UTC(y, m, 1) - 1);
  return endOfMonth.getTime() < now.getTime();
}
