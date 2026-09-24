import { sql } from "drizzle-orm";
import { db } from "../db.js";
import {
  isOptionalCategory,
  isRequiredCategory,
  type EmailCategory,
} from "./categories.js";

export const MAX_CAMPAIGN_RECIPIENTS = 50_000;

export interface AudienceExclusionBreakdown {
  noVerifiedAddress: number;
  suppressed: {
    total: number;
    bounce: number;
    complaint: number;
    unsubscribe: number;
    manual: number;
  };
  optedOut: number;
  suspendedAccount: number;
  closedAccount: number;
}

export interface ResolvedEmailAudience {
  category: EmailCategory;
  matched: number;
  recipientCount: number;
  breakdown: AudienceExclusionBreakdown;
  recipients: { userId: string; email: string; firstName: string | null; lastName: string | null }[];
}

function exclusionPredicates(category: EmailCategory) {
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

  const suppressed = sql`EXISTS (
    SELECT 1 FROM email_suppressions s
     WHERE s.email = lower(trim(u.email))
  )`;

  const noAddress = sql`(
    u.email IS NULL
    OR length(trim(u.email)) = 0
    OR u.is_verified = false
  )`;

  const closed = sql`u.deletion_state IN ('ELIGIBLE_FOR_ERASURE')`;

  const suspended = sql`u.is_suspended = true`;

  return { consent, suppressed, noAddress, closed, suspended };
}

export async function resolveEmailAudience(
  category: EmailCategory,
  opts?: { withIds?: boolean },
): Promise<ResolvedEmailAudience> {
  if (!isOptionalCategory(category) && !isRequiredCategory(category)) {
    throw new Error(`Unknown email category: ${category}`);
  }

  const p = exclusionPredicates(category);

  const live = sql`NOT ${p.closed} AND NOT ${p.suspended} AND NOT ${p.noAddress}`;

  const breakdownRows: any = await db.execute(sql`
    SELECT
      count(*)::int AS matched,
      count(*) FILTER (WHERE ${p.closed})::int AS closed_account,
      count(*) FILTER (WHERE NOT ${p.closed} AND ${p.suspended})::int AS suspended_account,
      count(*) FILTER (
        WHERE NOT ${p.closed} AND NOT ${p.suspended} AND ${p.noAddress}
      )::int AS no_address,
      count(*) FILTER (WHERE ${live} AND ${p.suppressed})::int AS suppressed_total,
      count(*) FILTER (
        WHERE ${live} AND ${p.suppressed}
          AND EXISTS (SELECT 1 FROM email_suppressions s
                       WHERE s.email = lower(trim(u.email)) AND s.reason = 'bounce')
      )::int AS suppressed_bounce,
      count(*) FILTER (
        WHERE ${live} AND ${p.suppressed}
          AND EXISTS (SELECT 1 FROM email_suppressions s
                       WHERE s.email = lower(trim(u.email)) AND s.reason = 'complaint')
      )::int AS suppressed_complaint,
      count(*) FILTER (
        WHERE ${live} AND ${p.suppressed}
          AND EXISTS (SELECT 1 FROM email_suppressions s
                       WHERE s.email = lower(trim(u.email)) AND s.reason = 'unsubscribe')
      )::int AS suppressed_unsubscribe,
      count(*) FILTER (
        WHERE ${live} AND ${p.suppressed}
          AND EXISTS (SELECT 1 FROM email_suppressions s
                       WHERE s.email = lower(trim(u.email)) AND s.reason = 'manual')
      )::int AS suppressed_manual,
      count(*) FILTER (WHERE ${live} AND NOT ${p.suppressed} AND ${p.consent})::int AS opted_out,
      count(*) FILTER (
        WHERE ${live} AND NOT ${p.suppressed} AND NOT ${p.consent}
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
    suspendedAccount: n(row.suspended_account),
    closedAccount: n(row.closed_account),
  };

  const recipientCount = n(row.will_receive);
  const matched = n(row.matched);

  if (!opts?.withIds) {
    return { category, matched, recipientCount, breakdown, recipients: [] };
  }

  const recipientRows: any = await db.execute(sql`
    SELECT u.id AS user_id, u.email AS email, u.first_name AS first_name, u.last_name AS last_name
      FROM users u
     WHERE ${live}
       AND NOT ${p.suppressed}
       AND NOT ${p.consent}
     ORDER BY u.id
     LIMIT ${MAX_CAMPAIGN_RECIPIENTS + 1}
  `);

  const rows: any[] = Array.isArray(recipientRows)
    ? recipientRows
    : (recipientRows?.rows ?? []);

  if (rows.length > MAX_CAMPAIGN_RECIPIENTS) {
    throw new Error(
      `This category resolves to more than ${MAX_CAMPAIGN_RECIPIENTS.toLocaleString("en-NG")} recipients. ` +
        `Raising the ceiling is a code change on purpose.`,
    );
  }

  const recipients = rows.map((r) => ({
    userId: String(r.user_id ?? r.userId),
    email: String(r.email),
    firstName: r.first_name ?? null,
    lastName: r.last_name ?? null,
  }));

  return { category, matched, recipientCount, breakdown, recipients };
}

export async function sampleRecipients(
  category: EmailCategory,
  limit = 5,
): Promise<{ userId: string; email: string; firstName: string | null }[]> {
  if (!isOptionalCategory(category) && !isRequiredCategory(category)) {
    throw new Error(`Unknown email category: ${category}`);
  }
  const p = exclusionPredicates(category);
  const live = sql`NOT ${p.closed} AND NOT ${p.suspended} AND NOT ${p.noAddress}`;

  const result: any = await db.execute(sql`
    SELECT u.id AS user_id, u.email AS email, u.first_name AS first_name
      FROM users u
     WHERE ${live}
       AND NOT ${p.suppressed}
       AND NOT ${p.consent}
     ORDER BY u.id
     LIMIT ${Math.min(Math.max(limit, 1), 20)}
  `);
  const rows: any[] = Array.isArray(result) ? result : (result?.rows ?? []);
  return rows.map((r) => ({
    userId: String(r.user_id),
    email: String(r.email),
    firstName: r.first_name ?? null,
  }));
}

export function excludedTotal(breakdown: AudienceExclusionBreakdown): number {
  return (
    breakdown.noVerifiedAddress +
    breakdown.suppressed.total +
    breakdown.optedOut +
    breakdown.suspendedAccount +
    breakdown.closedAccount
  );
}
