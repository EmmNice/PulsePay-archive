/**
 * Reading and writing one customer's email consent.
 * ─────────────────────────────────────────────────────────────────────────────
 * The rules this module enforces are stated in `categories.ts`; this is where they meet the
 * database. Three things are worth reading before changing anything here.
 *
 * ## 1. Absence is the default, so "subscribed" is computed, never selected
 *
 * `isSubscribed` cannot be a `SELECT subscribed`. A customer who has never touched preferences has
 * no row, and the correct answer for them is `true`. Every read therefore treats "no row" as
 * subscribed and only a row saying `subscribed = false` as an opt-out. See `emailPreferences` in
 * the schema for why the table is shaped that way.
 *
 * ## 2. The legacy global opt-out is still an opt-out
 *
 * Before this module there was one switch for all announcements: `users.broadcast_opt_out_at`.
 * Customers used it. It is read here as an opt-out of EVERY optional category, because the
 * alternative is that a customer who unsubscribed in March starts receiving `promotions` again the
 * day this ships — the worst possible outcome of a consent refactor, and one they would experience
 * as PulsePay ignoring them.
 *
 * It is deliberately NOT migrated into per-category rows. A backfill would have to invent four
 * decisions from one, and each invented row would be indistinguishable from a real choice — exactly
 * the property `email_preferences` is designed to preserve. So the legacy column stays as a
 * coarser, still-honoured signal, and a customer's next per-category action writes a real row.
 *
 * ## 3. Suppression is not handled here
 *
 * Nothing in this file consults `email_suppressions`. Consent answers "does this customer want
 * this?"; suppression answers "can this address receive anything?". They are combined in
 * `audience.ts` and in the delivery-time check, and keeping them apart is what stops a bounce being
 * reported to a customer as a preference they set.
 */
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

/** PostgreSQL error codes, so the translation below reads as intent rather than as a magic string. */
const PG_FOREIGN_KEY_VIOLATION = "23503";
const PG_CHECK_VIOLATION = "23514";

/**
 * Find the PostgreSQL SQLSTATE on an error, however deeply the driver has wrapped it.
 *
 * ## Why this walks a cause chain instead of reading `err.code`
 *
 * `err.code` is what you would write, and it is WRONG here. Drizzle raises its own
 * `DrizzleQueryError` and hangs the driver's error off `.cause`, so the SQLSTATE is one or two levels
 * down and the top-level object has no `code` at all. A translation keyed on `err.code` therefore never
 * fires: the violation propagates, and a caller who passed an unknown user id gets a 500 instead of the
 * `unknown_user` this function promises.
 *
 * That is not hypothetical — this function was written with `err?.code` and the real-Postgres test
 * caught it. A test with a mocked database could not have: a mock rejects with whatever shape the test
 * author invented, which would have been the shape the code already expected.
 *
 * Bounded depth, because an error whose `cause` chain is circular would otherwise hang the request.
 */
function pgErrorCode(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== "object" || depth > 5) return undefined;
  const code = (err as any).code;
  if (typeof code === "string" && /^\d{5}$/.test(code)) return code;
  return pgErrorCode((err as any).cause, depth + 1);
}

export type PreferenceWriteResult =
  | { ok: true; changed: boolean }
  /** The user id does not exist. Translated from a foreign-key violation. */
  | { ok: false; reason: "unknown_user" }
  /** The category is not one PulsePay sends. */
  | { ok: false; reason: "unknown_category" }
  /**
   * The category is contractual. Refused by the database CHECK as well as here — this branch is
   * reached first for a clear message, and the constraint is what makes it true.
   */
  | { ok: false; reason: "required_category"; category: string };

/**
 * Record a customer's decision about one optional category.
 *
 * ## Why this is an upsert on (user_id, category)
 *
 * A double-clicked unsubscribe issues two identical writes. Without a unique constraint and an
 * `ON CONFLICT`, that is two rows for the same person and category — and nothing downstream can
 * choose between them, so the customer's consent becomes a coin flip decided by row order. The
 * unique index is the ON CONFLICT target, so the second write updates the first.
 *
 * ## Why `updated_at` is only touched when the value changes
 *
 * `DO UPDATE ... WHERE subscribed IS DISTINCT FROM excluded.subscribed`. The timestamp is the
 * evidence of WHEN the customer decided, and a repeated identical request must not move it — the
 * question "when did you unsubscribe?" is answered from this column, and a request that refreshed
 * it on every call would destroy the fact being asked about. This mirrors `optOutOfBroadcasts`,
 * which keeps the first opt-out date for the same reason.
 */
export async function setEmailPreference(
  userId: string,
  category: string,
  subscribed: boolean,
): Promise<PreferenceWriteResult> {
  const refusal = refusalForUnsubscribe(category);
  if (refusal) {
    /*
     * Refused for BOTH directions, not just unsubscribing.
     *
     * Storing `('account_security', true)` would be harmless today and is still refused, because
     * the row would imply the category is switchable. A customer or an admin reading a `true` row
     * for a required category would reasonably conclude a `false` one is possible, and the next
     * feature built on that assumption is the one that breaks password resets. The CHECK refuses it
     * anyway; this returns the better message.
     */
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

    /*
     * An empty result means the row already held this exact value, so `setWhere` suppressed the
     * update. That is a successful no-op, not a failure: the customer's stated preference is what
     * they asked for.
     */
    return { ok: true, changed: written.length > 0 };
  } catch (err: any) {
    const code = pgErrorCode(err);
    if (code === PG_FOREIGN_KEY_VIOLATION) {
      /*
       * Translated rather than propagated. A preference for a non-existent customer is a caller
       * mistake and deserves a 4xx that names the problem; letting the violation surface produces a
       * 500, which tells the caller nothing and pages somebody for a bad request.
       */
      return { ok: false, reason: "unknown_user" };
    }
    if (code === PG_CHECK_VIOLATION) {
      /*
       * Only reachable if this function's own guard and the constraint ever disagree — a new
       * required category added to `categories.ts` but not yet to the CHECK, or vice versa. Reported
       * as the refusal it is rather than as a 500, and the mismatch is what the DDL parity test
       * exists to catch before it ships.
       */
      return { ok: false, reason: "required_category", category };
    }
    throw err;
  }
}

/**
 * Every optional category and whether this customer receives it.
 *
 * Returns a complete map, not just the stored rows. A caller rendering a preference screen needs
 * all four switches with their effective values, and making it assemble that from a partial list is
 * how "no row" gets rendered as "off".
 */
export async function getEmailPreferences(userId: string): Promise<{
  categories: { category: OptionalEmailCategory; subscribed: boolean; decidedAt: Date | null }[];
  /** True when the customer used the pre-category global switch and it still applies. */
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
      /*
       * The per-category row WINS over the legacy switch when one exists.
       *
       * Ordering matters and this is the direction that respects the customer's most recent, most
       * specific instruction: someone who globally unsubscribed years ago and has since explicitly
       * switched `product_updates` back on has asked for product updates. Letting the legacy column
       * override that would silently discard the newer decision.
       */
      if (row) {
        return { category, subscribed: row.subscribed, decidedAt: row.updatedAt };
      }
      return { category, subscribed: !legacyGlobalOptOut, decidedAt: null };
    }),
  };
}

/**
 * Whether ONE customer would receive ONE category, ignoring suppression.
 *
 * Used by the delivery-time re-check. Suppression is checked separately by the caller because the
 * two produce different `email_sends.status` values — `unsubscribed` and `suppressed` — and a
 * combined boolean would make them indistinguishable in the campaign record.
 */
export async function isSubscribedToCategory(
  userId: string,
  category: EmailCategory,
): Promise<boolean> {
  /*
   * Required categories short-circuit without a query. There is no representable row that could
   * turn one off, so reading the table could only ever return "subscribed" — and issuing the query
   * anyway would suggest the answer depends on data, which is the misunderstanding this module
   * exists to prevent.
   */
  if (isRequiredCategory(category)) return true;
  if (!isOptionalCategory(category)) return false;

  const [row] = await db
    .select({ subscribed: emailPreferences.subscribed })
    .from(emailPreferences)
    .where(
      and(eq(emailPreferences.userId, userId), eq(emailPreferences.category, category)),
    );

  // No row means subscribed. See the module header.
  if (!row) {
    const [user] = await db
      .select({ optOutAt: users.broadcastOptOutAt })
      .from(users)
      .where(eq(users.id, userId));
    return !user?.optOutAt;
  }
  return row.subscribed;
}

/**
 * Resolve one customer's unsubscribe via a per-send token.
 *
 * Returns the affected user and category so the caller can report what was switched off. A token
 * that matches nothing returns null and the caller answers with the same generic page it shows on
 * success — a token-probing attacker must not be able to tell a real token from a forged one.
 */
export async function categoriesForBulkCheck(): Promise<readonly EmailCategory[]> {
  return ALL_EMAIL_CATEGORIES;
}

/**
 * Opt a customer out of every optional category at once.
 *
 * This is what a one-click unsubscribe from a specific campaign escalates to ONLY when the campaign
 * category is not itself optional — which cannot normally happen, because required campaigns carry
 * no unsubscribe link. Kept explicit rather than looping in the route so the "all four" decision is
 * in one place and testable.
 */
export async function optOutOfAllOptional(userId: string): Promise<{ changed: number }> {
  let changed = 0;
  for (const category of OPTIONAL_EMAIL_CATEGORIES) {
    const result = await setEmailPreference(userId, category, false);
    if (result.ok && result.changed) changed += 1;
  }
  return { changed };
}

/**
 * Per-category opt-out counts, for the Subscribers screen.
 *
 * Counts only the rows that say `false`, because those are the only rows that mean anything about
 * exclusion. It deliberately does NOT report "subscribers" as a count of rows — the number of
 * subscribers is the user base minus these, and counting rows would report a brand-new product as
 * having zero subscribers when in fact it has all of them.
 */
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

/** Explicit opt-ins, for distinguishing "never decided" from "decided yes" on the Subscribers screen. */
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

/** The stored decisions for a set of users, for the Subscribers list. */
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
  /** Can this address be mailed at all — verified, present, account active. */
  deliverable: boolean;
  /** Why not, when `deliverable` is false. */
  undeliverableReason: "no_address" | "unverified" | "closed_account" | null;
  suppression: { reason: string; detail: string | null; createdAt: Date } | null;
  /** True when the customer used the pre-category global switch. */
  legacyGlobalOptOut: boolean;
  /**
   * Per-category effective state, for EVERY category — optional and required alike.
   *
   * Required categories are reported too, and always as `receives: true` unless the address is
   * suppressed or undeliverable. Omitting them would leave an operator unable to answer "is this
   * customer getting security mail?", which is the question that actually gets asked.
   */
  categories: {
    category: EmailCategory;
    optional: boolean;
    /** Whether a campaign in this category would reach them RIGHT NOW. */
    receives: boolean;
    /** Why not. Mirrors the audience resolver's precedence. */
    excludedBy: "suppressed" | "undeliverable" | "opted_out" | null;
    /** When they decided, for an explicit per-category decision. Null when they never did. */
    decidedAt: Date | null;
    /** True when a row exists — i.e. a deliberate decision rather than the default. */
    explicit: boolean;
  }[];
}

/**
 * Find customers and report, per person, what email they actually receive.
 *
 * ## Why this screen has to agree with the audience resolver
 *
 * An operator uses it to answer "why did this customer not get our email?". If it applied its own
 * version of the rules it would eventually disagree with the sender, and then the screen would be
 * confidently wrong about the one question it exists to answer.
 *
 * So the precedence here is deliberately the SAME as `exclusionPredicates` in `audience.ts`:
 * undeliverable, then suppressed, then opted out. It is expressed in TypeScript rather than SQL
 * because this is a per-person read of at most a page of customers, not a set operation over the whole
 * table — but the ORDER is copied, and `emailModule.db.test.ts` pins the two against each other so a
 * change to one that is not mirrored in the other fails a test rather than misleading an operator.
 *
 * The audience resolver remains the single source of truth for who gets mailed. This is a per-person
 * EXPLANATION of that same answer, never a second implementation of the decision.
 */
export async function searchSubscribers(
  query: string,
  limit = 50,
): Promise<SubscriberRow[]> {
  const term = `%${String(query ?? "").trim().toLowerCase()}%`;
  const capped = Math.min(Math.max(limit, 1), 200);

  /*
   * One query. A per-user follow-up for preferences and another for suppression would be 2N+1 round
   * trips for a page of results, and the aggregate keeps the whole answer at one point in time — two
   * reads could otherwise straddle a customer changing their mind mid-page.
   */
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

    /*
     * Deliverability, in the same order the resolver applies it. A closed account is checked first
     * because it overrides everything, then a missing address, then an unverified one.
     */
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

        /*
         * The consent question, and it only applies to optional categories. A required category has no
         * representable opt-out, so `optedOut` is false by construction — not by reading data.
         */
        const optedOut = optional
          ? decision
            ? decision.subscribed === false
            : legacyGlobalOptOut
          : false;

        // Precedence, mirroring audience.ts: undeliverable, then suppressed, then opted out.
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
