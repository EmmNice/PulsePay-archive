/**
 * Who receives a campaign, and why everybody else does not.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The number an administrator sees must BE the set that gets mailed
 *
 * This is the whole reason the file is shaped the way it is. A composer that previews 8,000 and
 * mails 6,200 is worse than one that previews nothing, because the operator reported 8,000 to
 * somebody. The failure is never an error — it is a correct-looking number that describes a
 * different set of people than the send did.
 *
 * So there is ONE definition of each exclusion, written once as a SQL fragment in
 * `exclusionPredicates`, and both the count and the recipient list are built from those same
 * fragments. The Audiences screen and the sender call the same function. A re-implementation of "the
 * same idea" in a second query is the specific thing this design forbids, because two queries that
 * agree today diverge the first time one of them is edited.
 *
 * ## Why the consent check is an ANTI-JOIN
 *
 * No preference row means subscribed (see `emailPreferences` in the schema). So the consent question
 * is "is there a row saying NO?", expressed as:
 *
 *     NOT EXISTS (SELECT 1 FROM email_preferences p
 *                  WHERE p.user_id = u.id AND p.category = $1 AND p.subscribed = false)
 *
 * A plain `JOIN email_preferences` would return only customers who HAVE a row, which is the
 * opposite of the intended set: the audience would be exactly the people who once visited a
 * settings screen, and a newly launched category would mail almost nobody. That mistake produces a
 * plausible, small, non-zero number — which is why it survives review.
 *
 * `idx_email_preferences_optout` is a partial index on `subscribed = false` precisely to serve this.
 *
 * ## Precedence, and why each excluded person is counted exactly once
 *
 * A customer can be excluded for several reasons at once. The breakdown assigns each excluded person
 * to ONE bucket so the numbers sum to the total — a breakdown whose parts overlap cannot be checked
 * against the whole, and an operator cannot tell whether 300 opted-out and 200 suppressed means 500
 * people or 350.
 *
 * The order is: no usable address → suppressed → opted out. Most fundamental first. Someone with no
 * verified address cannot be mailed whatever their preferences say, so reporting them as "opted out"
 * would send an operator looking for a consent problem that does not exist.
 */
import { sql } from "drizzle-orm";
import { db } from "../db.js";
import {
  isOptionalCategory,
  isRequiredCategory,
  type EmailCategory,
} from "./categories.js";

/**
 * The maximum recipients one campaign may resolve to.
 *
 * A ceiling, not a page size, and the same value the notification audience uses. It exists so a
 * category that accidentally matches the entire customer base cannot be sent by somebody who
 * believed it was narrow: the request fails and names the count rather than fanning out and being
 * discovered afterwards.
 */
export const MAX_CAMPAIGN_RECIPIENTS = 50_000;

export interface AudienceExclusionBreakdown {
  /** No address, a blank address, or an unverified one. */
  noVerifiedAddress: number;
  /** Suppressed, split by why. Applies to required categories too. */
  suppressed: {
    total: number;
    bounce: number;
    complaint: number;
    unsubscribe: number;
    manual: number;
  };
  /**
   * Opted out of THIS category.
   *
   * Always 0 for a required category — not because the query is skipped, but because no
   * representable row can exclude anybody from one. See `consentExclusionSql`.
   */
  optedOut: number;
  /** Closed or erased accounts. Never mailed, whatever the category. */
  ineligibleAccount: number;
}

export interface ResolvedEmailAudience {
  category: EmailCategory;
  /** Every account considered before exclusions. */
  matched: number;
  /** The number that will actually be mailed. Equal to `recipients.length` when ids were requested. */
  recipientCount: number;
  breakdown: AudienceExclusionBreakdown;
  /** Populated only when `withIds` was set. */
  recipients: { userId: string; email: string }[];
}

/**
 * The exclusion predicates, defined once.
 *
 * Every one is a boolean SQL fragment over `u`. The count query and the recipient query both read
 * these, which is what guarantees the preview and the send describe the same people.
 */
function exclusionPredicates(category: EmailCategory) {
  /*
   * ── Consent ──────────────────────────────────────────────────────────────────
   *
   * For a REQUIRED category this is the literal `false`: there is no representable row that could
   * exclude anybody, because the CHECK on `email_preferences.category` admits only the optional
   * four. Written as `false` rather than by skipping the clause so that the breakdown still has an
   * `optedOut` bucket (reporting 0) and the shape of the result does not change with the category —
   * a caller must not have to branch on category to read the answer.
   *
   * For an OPTIONAL category there are two ways to be opted out:
   *
   *   1. A per-category row saying `subscribed = false` — the anti-join described in the header.
   *   2. The LEGACY global switch, `users.broadcast_opt_out_at`, and ONLY when no per-category row
   *      exists. Customers used that switch before categories existed and it is still an opt-out;
   *      ignoring it would mean somebody who unsubscribed in March starts receiving promotions the
   *      day this ships. The `NOT EXISTS` guard is what lets a newer, more specific decision win:
   *      a customer who globally opted out and has since switched `product_updates` back on has a
   *      row, so the legacy column stops applying to that category. See `preferences.ts`.
   */
  const consent = isRequiredCategory(category)
    ? sql`false`
    : sql`(
        EXISTS (
          SELECT 1 FROM email_preferences p
           WHERE p.user_id = u.id
             AND p.category = ${category}
             AND p.subscribed = false
        )
        OR (
          u.broadcast_opt_out_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM email_preferences p2
             WHERE p2.user_id = u.id
               AND p2.category = ${category}
          )
        )
      )`;

  /*
   * ── Suppression ──────────────────────────────────────────────────────────────
   *
   * Applied identically for required and optional categories. `lower(trim(...))` matches the
   * normalisation `suppressAddress` writes — see `normaliseEmail`. Doing it here rather than
   * trusting `users.email` to already be lower-case is deliberate: the users table does not
   * normalise, and a case mismatch here fails OPEN, which is the one direction this check must
   * never fail in.
   */
  const suppressed = sql`EXISTS (
    SELECT 1 FROM email_suppressions s
     WHERE s.email = lower(trim(u.email))
  )`;

  /*
   * ── A usable address ─────────────────────────────────────────────────────────
   *
   * `is_verified` is the email-OTP gate. An unverified address is one nobody has proved they
   * control: it is a likely bounce, and mailing it repeatedly is how a sending domain earns the
   * reputation problem that then delays OTPs and debit alerts for everybody. Matches the existing
   * `mailableOnly` rule in notifications/audience.ts.
   */
  const noAddress = sql`(
    u.email IS NULL
    OR length(trim(u.email)) = 0
    OR u.is_verified = false
  )`;

  /*
   * ── An eligible account ──────────────────────────────────────────────────────
   *
   * An erased account's row survives for retention. Mailing it is at best a bounce and at worst a
   * message to somebody who exercised their right to be forgotten.
   */
  const ineligible = sql`u.deletion_state IN ('ELIGIBLE_FOR_ERASURE')`;

  return { consent, suppressed, noAddress, ineligible };
}

/**
 * Resolve the audience for one category.
 *
 * `withIds` materialises the recipient list; without it only counts are read, so the composer's
 * live count does not pull fifty thousand rows on every keystroke. Both paths apply the same
 * predicates, so the count is not an estimate of the send — it is the send, uncounted.
 */
export async function resolveEmailAudience(
  category: EmailCategory,
  opts?: { withIds?: boolean },
): Promise<ResolvedEmailAudience> {
  if (!isOptionalCategory(category) && !isRequiredCategory(category)) {
    throw new Error(`Unknown email category: ${category}`);
  }

  const p = exclusionPredicates(category);

  /*
   * The breakdown, in ONE pass over the table.
   *
   * A separate query per bucket would be read at a different instant, so the parts could not be
   * relied on to sum to the whole — a customer unsubscribing between two of them would be counted
   * in neither, or in both. One statement means one snapshot.
   *
   * The CASE arms are ordered, and that ordering is the precedence rule from the file header:
   * the first matching arm claims the row, so every excluded account lands in exactly one bucket.
   */
  const breakdownRows: any = await db.execute(sql`
    SELECT
      count(*)::int AS matched,
      count(*) FILTER (WHERE ${p.ineligible})::int AS ineligible,
      count(*) FILTER (WHERE NOT ${p.ineligible} AND ${p.noAddress})::int AS no_address,
      count(*) FILTER (
        WHERE NOT ${p.ineligible} AND NOT ${p.noAddress} AND ${p.suppressed}
      )::int AS suppressed_total,
      count(*) FILTER (
        WHERE NOT ${p.ineligible} AND NOT ${p.noAddress} AND ${p.suppressed}
          AND EXISTS (SELECT 1 FROM email_suppressions s
                       WHERE s.email = lower(trim(u.email)) AND s.reason = 'bounce')
      )::int AS suppressed_bounce,
      count(*) FILTER (
        WHERE NOT ${p.ineligible} AND NOT ${p.noAddress} AND ${p.suppressed}
          AND EXISTS (SELECT 1 FROM email_suppressions s
                       WHERE s.email = lower(trim(u.email)) AND s.reason = 'complaint')
      )::int AS suppressed_complaint,
      count(*) FILTER (
        WHERE NOT ${p.ineligible} AND NOT ${p.noAddress} AND ${p.suppressed}
          AND EXISTS (SELECT 1 FROM email_suppressions s
                       WHERE s.email = lower(trim(u.email)) AND s.reason = 'unsubscribe')
      )::int AS suppressed_unsubscribe,
      count(*) FILTER (
        WHERE NOT ${p.ineligible} AND NOT ${p.noAddress} AND ${p.suppressed}
          AND EXISTS (SELECT 1 FROM email_suppressions s
                       WHERE s.email = lower(trim(u.email)) AND s.reason = 'manual')
      )::int AS suppressed_manual,
      count(*) FILTER (
        WHERE NOT ${p.ineligible} AND NOT ${p.noAddress} AND NOT ${p.suppressed}
          AND ${p.consent}
      )::int AS opted_out,
      count(*) FILTER (
        WHERE NOT ${p.ineligible} AND NOT ${p.noAddress} AND NOT ${p.suppressed}
          AND NOT ${p.consent}
      )::int AS will_receive
    FROM users u
  `);

  const row: any = Array.isArray(breakdownRows)
    ? breakdownRows[0]
    : (breakdownRows?.rows?.[0] ?? {});

  const n = (v: unknown) => Number(v ?? 0) || 0;

  const breakdown: AudienceExclusionBreakdown = {
    noVerifiedAddress: n(row.no_address),
    suppressed: {
      total: n(row.suppressed_total),
      bounce: n(row.suppressed_bounce),
      complaint: n(row.suppressed_complaint),
      unsubscribe: n(row.suppressed_unsubscribe),
      manual: n(row.suppressed_manual),
    },
    optedOut: n(row.opted_out),
    ineligibleAccount: n(row.ineligible),
  };

  const recipientCount = n(row.will_receive);
  const matched = n(row.matched);

  if (!opts?.withIds) {
    return { category, matched, recipientCount, breakdown, recipients: [] };
  }

  /*
   * The recipient list, built from the SAME predicates negated.
   *
   * `LIMIT MAX + 1` so exceeding the ceiling is detectable without counting separately.
   */
  const recipientRows: any = await db.execute(sql`
    SELECT u.id AS user_id, u.email AS email
      FROM users u
     WHERE NOT ${p.ineligible}
       AND NOT ${p.noAddress}
       AND NOT ${p.suppressed}
       AND NOT ${p.consent}
     ORDER BY u.id
     LIMIT ${MAX_CAMPAIGN_RECIPIENTS + 1}
  `);

  const rows: any[] = Array.isArray(recipientRows)
    ? recipientRows
    : (recipientRows?.rows ?? []);

  if (rows.length > MAX_CAMPAIGN_RECIPIENTS) {
    /*
     * Refused rather than truncated. Sending to the first fifty thousand of a larger audience is the
     * worst outcome available: it looks like it worked, and the customers who missed out are
     * invisible.
     */
    throw new Error(
      `This category resolves to more than ${MAX_CAMPAIGN_RECIPIENTS.toLocaleString("en-NG")} recipients. ` +
        `Raising the ceiling is a code change on purpose.`,
    );
  }

  const recipients = rows.map((r) => ({
    userId: String(r.user_id ?? r.userId),
    email: String(r.email),
  }));

  return { category, matched, recipientCount, breakdown, recipients };
}

/**
 * Total excluded, for asserting the breakdown is complete.
 *
 * Exported because it is the property worth testing: `recipientCount + excludedTotal === matched`.
 * If a future exclusion is added without a bucket, that equality fails and the breakdown stops
 * silently under-reporting.
 */
export function excludedTotal(breakdown: AudienceExclusionBreakdown): number {
  return (
    breakdown.noVerifiedAddress +
    breakdown.suppressed.total +
    breakdown.optedOut +
    breakdown.ineligibleAccount
  );
}
