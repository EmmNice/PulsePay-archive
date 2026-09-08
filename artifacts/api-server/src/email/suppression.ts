/**
 * Addresses PulsePay must not send to.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Suppression outranks consent, including for required categories
 *
 * This is the rule that surprises people, so it is worth stating plainly: a hard bounce or a spam
 * complaint stops mail to that address even when the category is `account_security`.
 *
 * The reasoning is not that the obligation went away. It is that the obligation cannot be met by
 * sending to an address that rejects us — a bounced password reset does not reach anybody — and
 * continuing to try has a cost borne by every OTHER customer. Mailbox providers score a sending
 * domain on its bounce and complaint rate; a domain that keeps mailing dead addresses gets throttled
 * or filed as spam, and then the OTPs and debit alerts for the entire user base arrive late or not
 * at all. Suppressing one dead address protects the channel for everyone.
 *
 * What that obliges us to do instead is make the suppression VISIBLE, which is why the Subscribers
 * screen shows it per person with its reason, and why `email_sends` records `suppressed` rather than
 * silently dropping the recipient. A customer who is not receiving security mail should be
 * discoverable in one search, not inferred from an absence.
 *
 * ## Why the address is normalised on write
 *
 * Every read is an equality check. A suppression stored as `Ada@Example.com` and a send addressed to
 * `ada@example.com` would not match, and the failure mode is silent: the send proceeds, which is
 * exactly what this table exists to prevent. Normalising on write rather than on read means there is
 * one place to get it right instead of one place per query.
 */
import { inArray, sql } from "drizzle-orm";
import { emailSuppressions } from "@workspace/db";
import { db } from "../db.js";

export type SuppressionReason = "bounce" | "complaint" | "unsubscribe" | "manual";

export const SUPPRESSION_REASONS: readonly SuppressionReason[] = [
  "bounce",
  "complaint",
  "unsubscribe",
  "manual",
];

/**
 * The canonical form of an address for suppression purposes.
 *
 * Lower-cased and trimmed, and nothing else. Deliberately NOT doing provider-specific
 * normalisation — stripping Gmail's dots or `+tags` — because those rules differ per provider and
 * applying them would suppress addresses the customer considers distinct. The goal is to match the
 * same address written two ways, not to guess which addresses share a mailbox.
 */
export function normaliseEmail(email: string): string {
  return String(email ?? "").trim().toLowerCase();
}

/**
 * Record that an address must not be mailed. Idempotent; the FIRST reason is kept.
 *
 * `onConflictDoNothing`, not `DoUpdate`. A later `unsubscribe` must not overwrite an earlier
 * `bounce`, because the two answer different questions and the bounce is the one that explains why
 * mail stopped arriving. Overwriting would turn a deliverability incident into a customer preference
 * in the record, and the incident is what an operator needs to see.
 */
export async function suppressAddress(
  email: string,
  reason: SuppressionReason,
  detail?: string | null,
): Promise<{ suppressed: boolean; alreadySuppressed: boolean }> {
  const normalised = normaliseEmail(email);
  if (!normalised) return { suppressed: false, alreadySuppressed: false };

  const written = await db
    .insert(emailSuppressions)
    .values({
      email: normalised,
      reason,
      detail: detail ? String(detail).slice(0, 1_000) : null,
    })
    .onConflictDoNothing({ target: emailSuppressions.email })
    .returning({ id: emailSuppressions.id });

  return { suppressed: written.length > 0, alreadySuppressed: written.length === 0 };
}

/**
 * Remove a suppression, for an address a customer has proved they control again.
 *
 * Exists because a bounce can be transient-misclassified or a mailbox can be repaired, and without
 * this the only remedy is a database edit. It is a privileged action and the route enforces that —
 * un-suppressing an address that genuinely rejects mail re-damages the sending reputation, so it
 * must be a decision somebody is accountable for rather than a self-service button.
 */
export async function unsuppressAddress(email: string): Promise<{ removed: boolean }> {
  const normalised = normaliseEmail(email);
  if (!normalised) return { removed: false };
  const deleted = await db
    .delete(emailSuppressions)
    .where(sql`${emailSuppressions.email} = ${normalised}`)
    .returning({ id: emailSuppressions.id });
  return { removed: deleted.length > 0 };
}

/** The suppression on one address, or null. Used by the delivery-time re-check. */
export async function suppressionFor(
  email: string,
): Promise<{ reason: SuppressionReason; detail: string | null; createdAt: Date } | null> {
  const normalised = normaliseEmail(email);
  if (!normalised) return null;
  const [row] = await db
    .select({
      reason: emailSuppressions.reason,
      detail: emailSuppressions.detail,
      createdAt: emailSuppressions.createdAt,
    })
    .from(emailSuppressions)
    .where(sql`${emailSuppressions.email} = ${normalised}`);
  return row
    ? { reason: row.reason as SuppressionReason, detail: row.detail, createdAt: row.createdAt }
    : null;
}

/** True when this address must not be mailed. */
export async function isSuppressed(email: string): Promise<boolean> {
  return (await suppressionFor(email)) !== null;
}

/**
 * Which of these addresses are suppressed, as a set.
 *
 * A bulk form because the alternative — one query per recipient during a fan-out — is tens of
 * thousands of round trips for a large campaign. Addresses are normalised before the lookup so the
 * caller can pass raw `users.email` values.
 */
export async function suppressedAmong(emails: string[]): Promise<Set<string>> {
  const normalised = [...new Set(emails.map(normaliseEmail).filter(Boolean))];
  if (normalised.length === 0) return new Set();

  const rows = await db
    .select({ email: emailSuppressions.email })
    .from(emailSuppressions)
    .where(inArray(emailSuppressions.email, normalised));

  return new Set(rows.map((r) => r.email));
}

/** Suppression counts by reason, for the Audiences breakdown. */
export async function suppressionCountsByReason(): Promise<Record<SuppressionReason, number>> {
  const rows = await db
    .select({ reason: emailSuppressions.reason, n: sql<number>`count(*)::int` })
    .from(emailSuppressions)
    .groupBy(emailSuppressions.reason);

  const counts = { bounce: 0, complaint: 0, unsubscribe: 0, manual: 0 } as Record<
    SuppressionReason,
    number
  >;
  for (const row of rows) {
    if ((SUPPRESSION_REASONS as readonly string[]).includes(row.reason)) {
      counts[row.reason as SuppressionReason] = row.n;
    }
  }
  return counts;
}

/** The suppression list, newest first, for the Subscribers screen. */
export async function listSuppressions(limit = 200, offset = 0) {
  return db
    .select()
    .from(emailSuppressions)
    .orderBy(sql`${emailSuppressions.createdAt} DESC`)
    .limit(Math.min(limit, 500))
    .offset(offset);
}
