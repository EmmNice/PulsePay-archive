import { and, eq, inArray, sql } from "drizzle-orm";
import { emailPreferences, users } from "@workspace/db";
import { db } from "../db.js";
import {
  ALL_EMAIL_CATEGORIES,
  OPTIONAL_EMAIL_CATEGORIES,
  isOptionalCategory,
  isRequiredCategory,
  refusalForUnsubscribe,
  type EmailCategory,
  type OptionalEmailCategory,
} from "./categories.js";

const PG_FOREIGN_KEY_VIOLATION = "23503";
const PG_CHECK_VIOLATION = "23514";

function pgErrorCode(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== "object" || depth > 5) return undefined;
  const code = (err as any).code;
  if (typeof code === "string" && /^\d{5}$/.test(code)) return code;
  return pgErrorCode((err as any).cause, depth + 1);
}

export type PreferenceWriteResult =
  | { ok: true; changed: boolean }
  | { ok: false; reason: "unknown_user" }
  | { ok: false; reason: "unknown_category" }
  | { ok: false; reason: "required_category"; category: string };

export async function setEmailPreference(
  userId: string,
  category: string,
  subscribed: boolean,
): Promise<PreferenceWriteResult> {
  const refusal = refusalForUnsubscribe(category);
  if (refusal) {
    return refusal.kind === "unknown_category"
      ? { ok: false, reason: "unknown_category" }
      : { ok: false, reason: "required_category", category: refusal.category };
  }

  try {
    const written = await db
      .insert(emailPreferences)
      .values({ userId, category, subscribed })
      .onConflictDoUpdate({
        target: [emailPreferences.userId, emailPreferences.category],
        set: { subscribed, updatedAt: new Date() },
        setWhere: sql`${emailPreferences.subscribed} IS DISTINCT FROM ${subscribed}`,
      })
      .returning({ id: emailPreferences.id });

    return { ok: true, changed: written.length > 0 };
  } catch (err: any) {
    const code = pgErrorCode(err);
    if (code === PG_FOREIGN_KEY_VIOLATION) {
      return { ok: false, reason: "unknown_user" };
    }
    if (code === PG_CHECK_VIOLATION) {
      return { ok: false, reason: "required_category", category };
    }
    throw err;
  }
}

export async function getEmailPreferences(userId: string): Promise<{
  categories: { category: OptionalEmailCategory; subscribed: boolean; decidedAt: Date | null }[];
  legacyGlobalOptOut: boolean;
}> {
  const [rows, [user]] = await Promise.all([
    db
      .select({
        category: emailPreferences.category,
        subscribed: emailPreferences.subscribed,
        updatedAt: emailPreferences.updatedAt,
      })
      .from(emailPreferences)
      .where(eq(emailPreferences.userId, userId)),
    db.select({ optOutAt: users.broadcastOptOutAt }).from(users).where(eq(users.id, userId)),
  ]);

  const stored = new Map(rows.map((r) => [r.category, r]));
  const legacyGlobalOptOut = !!user?.optOutAt;

  return {
    legacyGlobalOptOut,
    categories: OPTIONAL_EMAIL_CATEGORIES.map((category) => {
      const row = stored.get(category);
      if (row) {
        return { category, subscribed: row.subscribed, decidedAt: row.updatedAt };
      }
      return { category, subscribed: !legacyGlobalOptOut, decidedAt: null };
    }),
  };
}

export async function isSubscribedToCategory(
  userId: string,
  category: EmailCategory,
): Promise<boolean> {
  if (isRequiredCategory(category)) return true;
  if (!isOptionalCategory(category)) return false;

  const [row] = await db
    .select({ subscribed: emailPreferences.subscribed })
    .from(emailPreferences)
    .where(
      and(eq(emailPreferences.userId, userId), eq(emailPreferences.category, category)),
    );

  if (!row) {
    const [user] = await db
      .select({ optOutAt: users.broadcastOptOutAt })
      .from(users)
      .where(eq(users.id, userId));
    return !user?.optOutAt;
  }
  return row.subscribed;
}

export async function categoriesForBulkCheck(): Promise<readonly EmailCategory[]> {
  return ALL_EMAIL_CATEGORIES;
}

export async function optOutOfAllOptional(userId: string): Promise<{ changed: number }> {
  let changed = 0;
  for (const category of OPTIONAL_EMAIL_CATEGORIES) {
    const result = await setEmailPreference(userId, category, false);
    if (result.ok && result.changed) changed += 1;
  }
  return { changed };
}

export async function optOutCountsByCategory(): Promise<Record<string, number>> {
  const rows = await db
    .select({
      category: emailPreferences.category,
      n: sql<number>`count(*)::int`,
    })
    .from(emailPreferences)
    .where(eq(emailPreferences.subscribed, false))
    .groupBy(emailPreferences.category);

  const counts: Record<string, number> = {};
  for (const category of OPTIONAL_EMAIL_CATEGORIES) counts[category] = 0;
  for (const row of rows) counts[row.category] = row.n;
  return counts;
}

export async function explicitOptInCountsByCategory(): Promise<Record<string, number>> {
  const rows = await db
    .select({
      category: emailPreferences.category,
      n: sql<number>`count(*)::int`,
    })
    .from(emailPreferences)
    .where(eq(emailPreferences.subscribed, true))
    .groupBy(emailPreferences.category);

  const counts: Record<string, number> = {};
  for (const category of OPTIONAL_EMAIL_CATEGORIES) counts[category] = 0;
  for (const row of rows) counts[row.category] = row.n;
  return counts;
}

export async function preferencesForUsers(userIds: string[]) {
  if (userIds.length === 0) return [];
  return db
    .select({
      userId: emailPreferences.userId,
      category: emailPreferences.category,
      subscribed: emailPreferences.subscribed,
      updatedAt: emailPreferences.updatedAt,
    })
    .from(emailPreferences)
    .where(inArray(emailPreferences.userId, userIds));
}

export interface SubscriberRow {
  userId: string;
  email: string | null;
  firstName: string | null;
  deliverable: boolean;
  undeliverableReason: "no_address" | "unverified" | "closed_account" | null;
  suppression: { reason: string; detail: string | null; createdAt: Date } | null;
  legacyGlobalOptOut: boolean;
  categories: {
    category: EmailCategory;
    optional: boolean;
    receives: boolean;
    excludedBy: "suppressed" | "undeliverable" | "opted_out" | null;
    decidedAt: Date | null;
    explicit: boolean;
  }[];
}

export async function searchSubscribers(
  query: string,
  limit = 50,
): Promise<SubscriberRow[]> {
  const term = `%${String(query ?? "").trim().toLowerCase()}%`;
  const capped = Math.min(Math.max(limit, 1), 200);

  const result: any = await db.execute(sql`
    SELECT
      u.id                    AS user_id,
      u.email                 AS email,
      u.first_name            AS first_name,
      u.is_verified           AS is_verified,
      u.deletion_state        AS deletion_state,
      u.broadcast_opt_out_at  AS broadcast_opt_out_at,
      s.reason                AS suppression_reason,
      s.detail                AS suppression_detail,
      s.created_at            AS suppression_at,
      COALESCE(
        (
          SELECT json_agg(json_build_object(
            'category',   p.category,
            'subscribed', p.subscribed,
            'updatedAt',  p.updated_at
          ))
            FROM email_preferences p
           WHERE p.user_id = u.id
        ),
        '[]'::json
      ) AS preferences
      FROM users u
      LEFT JOIN email_suppressions s ON s.email = lower(trim(u.email))
     WHERE lower(COALESCE(u.email, '')) LIKE ${term}
        OR lower(COALESCE(u.first_name, '')) LIKE ${term}
        OR lower(u.id) LIKE ${term}
     ORDER BY u.email
     LIMIT ${capped}
  `);

  const rows: any[] = Array.isArray(result) ? result : (result?.rows ?? []);

  return rows.map((row) => {
    const email = row.email ?? null;
    const legacyGlobalOptOut = !!row.broadcast_opt_out_at;

    const stored = new Map<string, { subscribed: boolean; updatedAt: string }>();
    const raw = typeof row.preferences === "string" ? JSON.parse(row.preferences) : row.preferences;
    for (const p of raw ?? []) stored.set(String(p.category), p);

    const closed = String(row.deletion_state ?? "") === "ELIGIBLE_FOR_ERASURE";
    const noAddress = !email || String(email).trim().length === 0;
    const unverified = row.is_verified !== true;

    const undeliverableReason = closed
      ? ("closed_account" as const)
      : noAddress
        ? ("no_address" as const)
        : unverified
          ? ("unverified" as const)
          : null;
    const deliverable = undeliverableReason === null;

    const suppression = row.suppression_reason
      ? {
          reason: String(row.suppression_reason),
          detail: row.suppression_detail ?? null,
          createdAt: new Date(row.suppression_at),
        }
      : null;

    return {
      userId: String(row.user_id),
      email,
      firstName: row.first_name ?? null,
      deliverable,
      undeliverableReason,
      suppression,
      legacyGlobalOptOut,
      categories: ALL_EMAIL_CATEGORIES.map((category) => {
        const optional = isOptionalCategory(category);
        const decision = stored.get(category);

        const optedOut = optional
          ? decision
            ? decision.subscribed === false
            : legacyGlobalOptOut
          : false;

        const excludedBy = !deliverable
          ? ("undeliverable" as const)
          : suppression
            ? ("suppressed" as const)
            : optedOut
              ? ("opted_out" as const)
              : null;

        return {
          category,
          optional,
          receives: excludedBy === null,
          excludedBy,
          decidedAt: decision ? new Date(decision.updatedAt) : null,
          explicit: !!decision,
        };
      }),
    };
  });
}
