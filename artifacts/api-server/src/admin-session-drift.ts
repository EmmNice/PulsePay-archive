/**
 * Remember which addresses an admin session has already been reported from.
 *
 * ## Why
 *
 * `admin_session_ip_drift` was written on every admin API request whose source address
 * differed from the one the session cookie was issued to. Under the default `observe`
 * binding mode that is the normal state of affairs on a mobile network — the carrier
 * reassigns the operator's public address every few minutes — so a single admin clicking
 * through the console produced dozens of byte-identical rows, and an email for each.
 *
 * The event is worth keeping. What an investigator asks is "which addresses has this
 * session been used from", and that is a SET. Recording the same answer once per HTTP
 * request does not make the set more complete, it makes it harder to read and grows the
 * table for nothing.
 *
 * So: one record per (session, address). A newly rotated address is a new fact and is
 * recorded; the fiftieth request from an address already recorded is not.
 *
 * ## Why in-memory is the right amount of machinery
 *
 * This is a de-duplication hint for a log line, not a control. Losing it on redeploy
 * costs one extra row per active session, which is why it does not justify a table, a
 * migration or a round trip to the database on every admin request. The same reasoning as
 * `providerDiag`'s in-process failure ring.
 *
 * It is deliberately NOT used to decide whether to honour a request. Nothing here can
 * grant access, so a stale or evicted entry cannot weaken the session check — at worst it
 * produces a duplicate audit row.
 */

/**
 * How long a (session, address) pair stays suppressed.
 *
 * Comfortably longer than an admin working session, so a continuous stretch of work from
 * one rotated address yields one row. Short enough that returning to the console the next
 * day records the address again, which is the correct behaviour: "used from here today"
 * is a different fact from "used from here last week".
 */
const DRIFT_RECORD_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Bound on tracked pairs.
 *
 * The key contains an address, and addresses are attacker-influenced, so an unbounded map
 * would be a memory-exhaustion vector reachable by anyone able to provoke drift events.
 * Eviction only ever causes an extra audit row.
 */
const DRIFT_MAX_ENTRIES = 2000;

/** key → when it was last recorded */
const recorded = new Map<string, number>();

/**
 * Has this session already been reported from this address recently?
 *
 * Returns true when the caller SHOULD write the event — i.e. this pairing is new — and
 * marks it as seen.
 *
 * `verifiedAt` is part of the key because it is the closest thing the stateless cookie has
 * to a session identifier: it is set when two-factor completed and does not change as the
 * idle window is touched. Re-authenticating produces a new value, so a fresh session
 * re-reports its addresses rather than inheriting the previous session's suppression —
 * which is what you want, since "this new session was used from an unexpected address" is
 * exactly the fact worth capturing.
 */
export function shouldRecordAdminIpDrift(
  userId: string,
  verifiedAt: number,
  observedIp: string,
  now: number = Date.now(),
): boolean {
  const key = `${userId}:${verifiedAt}:${observedIp}`;
  const last = recorded.get(key);
  if (last !== undefined && now - last < DRIFT_RECORD_TTL_MS) return false;

  if (recorded.size >= DRIFT_MAX_ENTRIES && last === undefined) {
    /*
     * Drop expired entries first; only fall back to evicting the oldest live one if the
     * map is genuinely full of current sessions. Sweeping opportunistically here rather
     * than on a timer keeps this module free of background work.
     */
    for (const [k, t] of recorded) {
      if (now - t >= DRIFT_RECORD_TTL_MS) recorded.delete(k);
    }
    if (recorded.size >= DRIFT_MAX_ENTRIES) {
      const oldest = recorded.keys().next().value;
      if (oldest !== undefined) recorded.delete(oldest);
    }
  }

  recorded.set(key, now);
  return true;
}

/** Test seam — this cache is process-global and would leak between test cases. */
export function __resetAdminIpDriftCacheForTests(): void {
  recorded.clear();
}
