/**
 * Parsing RFC-5322 Message-ID lists.
 * ─────────────────────────────────────────────────────────────────────────────
 * Its own module because two layers need it and neither should import the other. The provider adapter
 * reads `In-Reply-To` and `References` off a webhook payload; the support layer walks the same lists to
 * thread a reply onto a case. Putting the function in either one would mean `support/` importing a
 * vendor adapter — the exact coupling `email/types.ts` exists to prevent — or an adapter importing the
 * ticket domain, which is the same mistake pointing the other way.
 *
 * Pure text, no database, no provider. A Message-ID is an email-protocol concept, not a vendor one.
 */

/**
 * Split a `Message-ID`, `In-Reply-To` or `References` header into individual ids.
 *
 * Angle brackets are the standard form and are KEPT, because that is how the ids are stored when a
 * message is sent — stripping them here would mean every lookup missed. The bracketless fallback exists
 * because some senders omit them, and losing a thread over a malformed header punishes the customer for
 * their mail client's mistake.
 */
export function parseMessageIdList(raw: string | null | undefined): string[] {
  const value = String(raw ?? "").trim();
  if (!value) return [];
  const matches = value.match(/<[^>]+>/g);
  if (matches) return matches.map((m) => m.trim());
  // Some senders omit the brackets. Accept a bare token rather than lose the thread.
  return value.split(/[\s,]+/).filter(Boolean);
}
