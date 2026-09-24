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

export function normaliseEmail(email: string): string {
  return String(email ?? "").trim().toLowerCase();
}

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

export async function unsuppressAddress(email: string): Promise<{ removed: boolean }> {
  const normalised = normaliseEmail(email);
  if (!normalised) return { removed: false };
  const deleted = await db
    .delete(emailSuppressions)
    .where(sql`${emailSuppressions.email} = ${normalised}`)
    .returning({ id: emailSuppressions.id });
  return { removed: deleted.length > 0 };
}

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

export async function isSuppressed(email: string): Promise<boolean> {
  return (await suppressionFor(email)) !== null;
}

export async function suppressedAmong(emails: string[]): Promise<Set<string>> {
  const normalised = [...new Set(emails.map(normaliseEmail).filter(Boolean))];
  if (normalised.length === 0) return new Set();

  const rows = await db
    .select({ email: emailSuppressions.email })
    .from(emailSuppressions)
    .where(inArray(emailSuppressions.email, normalised));

  return new Set(rows.map((r) => r.email));
}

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

export async function listSuppressions(limit = 200, offset = 0) {
  return db
    .select()
    .from(emailSuppressions)
    .orderBy(sql`${emailSuppressions.createdAt} DESC`)
    .limit(Math.min(limit, 500))
    .offset(offset);
}
