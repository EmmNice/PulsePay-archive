/**
 * Who a broadcast goes to.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS IS ITS OWN MODULE
 *
 * The existing composer had two options: one user, or `storage.getAllUsers()`. Targeting turns
 * that into a query somebody composes in a form, minutes before it reaches every customer on
 * the platform, and the failure mode is not an error — it is a correct-looking message
 * delivered to the wrong people, discovered by them.
 *
 * So the filter is built and counted separately from being sent. `resolveAudience` answers "how
 * many, and which ids" without sending anything, which is what lets the admin UI show a count
 * before the button is pressed. An audience nobody previewed is an audience nobody checked.
 *
 * ── WHY NOT REUSE getAllUsers AND FILTER IN JAVASCRIPT ───────────────────────
 *
 * `storage.getAllUsers()` is an unfiltered `users LEFT JOIN wallets` with no limit. Filtering
 * its result in memory works at today's size and stops working silently — the query gets slower,
 * then the request times out, and the symptom is a broadcast that half-sent. The filters here are
 * SQL predicates so the database does the work and the count is the same query as the send.
 */

import { and, eq, gte, inArray, isNull, lte, not, sql } from "drizzle-orm";
import { users, virtualCards, wallets } from "@workspace/db";
import { db } from "../db.js";

/** The filters an admin can compose. All are optional; all are ANDed. */
export interface AudienceFilter {
  /** Send to exactly these customers. When set, every other filter is ignored. */
  userIds?: string[];
  /** KYC tiers to include, e.g. [2, 3]. Empty or absent means every tier. */
  kycTiers?: number[];
  /** Minimum naira wallet balance, inclusive. */
  minBalance?: number;
  /** Maximum naira wallet balance, inclusive. */
  maxBalance?: number;
  /**
   * `with` — holds at least one live USD card.
   * `without` — holds none.
   *
   * "Live" excludes terminated cards deliberately: a customer whose only card was terminated
   * has no card, and a "get your first card" campaign that skips them because of a card they
   * cannot use is the campaign failing at its one job.
   */
  usdCard?: "with" | "without";
}

export type AudienceScope = "all" | "filtered" | "explicit";

export interface ResolvedAudience {
  scope: AudienceScope;
  userIds: string[];
  /** Human description of the filter, stored on the broadcast for the audit trail. */
  description: string;
}

/** True when no filter narrows the audience at all. */
export function isUnfiltered(filter: AudienceFilter): boolean {
  return (
    !filter.userIds?.length &&
    !filter.kycTiers?.length &&
    filter.minBalance === undefined &&
    filter.maxBalance === undefined &&
    !filter.usdCard
  );
}

/**
 * Plain-English description of a filter, for the confirmation dialog and the audit record.
 *
 * Written out rather than storing the raw JSON, because the question asked six months later is
 * "who received this?" and a reader should not have to reconstruct that from a predicate. Pure,
 * so it is assertable without a database.
 */
export function describeAudience(filter: AudienceFilter): string {
  if (filter.userIds?.length) {
    return filter.userIds.length === 1
      ? "1 specific customer"
      : `${filter.userIds.length} specific customers`;
  }
  const parts: string[] = [];
  if (filter.kycTiers?.length) {
    parts.push(`KYC tier ${[...filter.kycTiers].sort().join(", ")}`);
  }
  if (filter.minBalance !== undefined && filter.maxBalance !== undefined) {
    parts.push(`balance ₦${filter.minBalance.toLocaleString("en-NG")}–₦${filter.maxBalance.toLocaleString("en-NG")}`);
  } else if (filter.minBalance !== undefined) {
    parts.push(`balance ≥ ₦${filter.minBalance.toLocaleString("en-NG")}`);
  } else if (filter.maxBalance !== undefined) {
    parts.push(`balance ≤ ₦${filter.maxBalance.toLocaleString("en-NG")}`);
  }
  if (filter.usdCard === "with") parts.push("holds a USD card");
  if (filter.usdCard === "without") parts.push("has no USD card");

  return parts.length === 0 ? "All customers" : parts.join(" · ");
}

/**
 * Validate a filter before it is trusted.
 *
 * Returns an error string, or null when the filter is sound. Two of these are worth naming:
 *
 *  - An INVERTED balance range (`min > max`) matches nobody. Silently sending to nobody looks
 *    like success and is discovered when somebody asks why the campaign had no effect.
 *  - A tier outside 0–3 is a typo, and including it would quietly widen or narrow the audience
 *    depending on which way the mistake went.
 */
export function validateAudience(filter: AudienceFilter): string | null {
  if (filter.userIds?.length && filter.userIds.length > 500) {
    return "Explicit recipient lists are capped at 500. Use filters for anything larger.";
  }
  if (filter.kycTiers?.length) {
    const bad = filter.kycTiers.filter((t) => !Number.isInteger(t) || t < 0 || t > 3);
    if (bad.length) return `Invalid KYC tier(s): ${bad.join(", ")}. Valid tiers are 0–3.`;
  }
  for (const [label, value] of [
    ["minBalance", filter.minBalance],
    ["maxBalance", filter.maxBalance],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      return `${label} must be a non-negative amount.`;
    }
  }
  if (
    filter.minBalance !== undefined &&
    filter.maxBalance !== undefined &&
    filter.minBalance > filter.maxBalance
  ) {
    return "The balance range is inverted — minimum is above maximum, so it matches nobody.";
  }
  if (filter.usdCard && filter.usdCard !== "with" && filter.usdCard !== "without") {
    return `usdCard must be "with" or "without".`;
  }
  return null;
}

/**
 * The maximum recipients one broadcast may resolve to.
 *
 * A ceiling, not a page size. It exists so that a filter which accidentally matches the entire
 * customer base cannot be sent by somebody who believed it was narrow — the request fails and
 * names the count, rather than fanning out and being discovered afterwards. Raising it is a code
 * change on purpose: "send to everyone" should be a decision, and `scope: "all"` is the explicit
 * way to say it.
 */
export const MAX_FILTERED_RECIPIENTS = 50_000;

/**
 * Turn a filter into a list of user ids.
 *
 * `countOnly` skips materialising the ids, so the composer's live preview does not pull fifty
 * thousand strings across the wire on every keystroke.
 *
 * `mailableOnly` narrows to customers an EMAIL can actually reach — see the option's docblock. It
 * is applied inside this one query rather than by filtering the returned ids, so that a count and a
 * send always describe the same set of people.
 */
export async function resolveAudience(
  filter: AudienceFilter,
  opts?: {
    countOnly?: boolean;
    /**
     * Restrict to customers who can be emailed a BROADCAST.
     *
     * Three conditions, and each is here because sending anyway is worse than not sending:
     *
     *   an address exists          `email` is nullable on `users`. A null recipient is refused by
     *                              `queueEmail` anyway, so including them only inflates the count.
     *   the address is verified    `isVerified` is the email-OTP gate. An unverified address is one
     *                              nobody has proved they control — it is a likely bounce, and
     *                              mailing it repeatedly is how a sending domain earns a
     *                              reputation problem that then delays OTPs and debit alerts.
     *   they have not opted out    `broadcast_opt_out_at IS NULL`.
     *
     * Only meaningful for broadcasts, which is why it is opt-in rather than the default: the push
     * and in-app callers of this function do not care whether a customer has an email address, and
     * a customer who has opted out of EMAIL announcements has said nothing about push.
     *
     * Deliberately applied to the `explicit` branch too. "Send to exactly these three people" is a
     * narrower intent than a filter, but it is not consent — an admin pasting a list of ids must
     * not be able to mail somebody who has opted out.
     */
    mailableOnly?: boolean;
  },
): Promise<ResolvedAudience & { total: number }> {
  const description = describeAudience(filter);

  /*
   * The mailability predicate, shared by the explicit and filtered branches so an opt-out cannot be
   * bypassed by pasting a list of ids. See the `mailableOnly` docblock for why each clause is here.
   */
  const mailable = [
    sql`${users.email} IS NOT NULL`,
    sql`length(trim(${users.email})) > 0`,
    eq(users.isVerified, true),
    isNull(users.broadcastOptOutAt),
    /*
     * ── PER-CATEGORY OPT-OUTS AND SUPPRESSIONS, WHICH THIS PATH IGNORED ─────────
     *
     * `broadcastOptOutAt` above is the LEGACY global switch, and until now it was the only consent
     * this resolver knew about. Two whole mechanisms were being bypassed:
     *
     *   1. **`email_preferences`.** The per-category table, its CHECK constraint, the customer-facing
     *      `GET/POST /api/email-preferences/categories` routes and `setEmailPreference` all exist and
     *      work — the newer campaign pipeline honours them at fan-out AND again at delivery. The
     *      legacy broadcaster consulted none of it. So a customer who switched off `promotions` or
     *      `newsletter` through the API kept receiving every legacy broadcast, and from their side
     *      that is indistinguishable from PulsePay ignoring them.
     *   2. **`email_suppressions`.** A hard bounce or a spam complaint suppresses an address, and the
     *      schema's own docblock says suppression outranks consent — including for required
     *      categories — because continuing to mail dead addresses is what gets a sending domain
     *      throttled for everybody. `suppressionFor` had exactly ONE non-test caller in the codebase,
     *      on the campaign path.
     *
     * ## Why raw SQL sub-selects rather than joins
     *
     * Both must be ANTI-joins. A `LEFT JOIN email_preferences` filtered on `subscribed = false` looks
     * equivalent and is not: the invariant is **no row means subscribed**, so the vast majority of
     * customers have no row at all, and any formulation that requires one mails only the people who
     * have visited a settings screen. `NOT EXISTS` is the form that treats absence as consent.
     *
     * Suppression is keyed on the ADDRESS, not the user id — deliberately, per its schema — so it is
     * matched on `lower(trim(email))`, which is exactly how `normaliseEmail` writes it.
     *
     * ## Scope: the OPTIONAL categories only
     *
     * A legacy broadcast is an announcement, which is optional mail by definition — it is the one
     * thing the unsubscribe control is FOR. So opting out of any optional category is honoured here.
     * This deliberately does NOT gate transactional mail: a debit alert is a required category and no
     * preference switches it off. That distinction is the whole reason `categories.ts` splits the two.
     *
     * The predicate is in `mailable`, so it applies to the explicit-id branch as well. An admin
     * pasting a clipboard of user ids is not consent, and that is the branch that gets missed.
     */
    sql`NOT EXISTS (
      SELECT 1 FROM email_preferences p
       WHERE p.user_id = ${users.id}
         AND p.subscribed = false
         AND p.category IN ('promotions', 'product_updates', 'newsletter', 'tips')
    )`,
    sql`NOT EXISTS (
      SELECT 1 FROM email_suppressions s
       WHERE s.email = lower(trim(${users.email}))
    )`,
  ];

  // An explicit list bypasses the filters entirely. Deliberate: "send to these three people"
  // and "send to everyone on tier 2" are different intents, and silently intersecting them
  // would produce an audience the admin did not describe.
  if (filter.userIds?.length) {
    const ids = [...new Set(filter.userIds)];
    if (!opts?.mailableOnly) {
      return { scope: "explicit", userIds: ids, total: ids.length, description };
    }
    /*
     * An explicit list still has to be checked against the database when it is going to be mailed.
     * The ids came from an admin's clipboard; whether those people have a verified address and have
     * not opted out is not something the list can say.
     */
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, ids), ...mailable));
    const allowed = rows.map((r) => r.id);
    return { scope: "explicit", userIds: allowed, total: allowed.length, description };
  }

  const conditions: any[] = [];
  if (opts?.mailableOnly) conditions.push(...mailable);

  /*
   * Never message a deleted or erased account.
   *
   * Applied to every filter including the unfiltered case, so it cannot be forgotten. An erased
   * account's row survives for retention, and mailing it is at best a bounce and at worst a
   * message to somebody who exercised their right to be forgotten.
   */
  conditions.push(not(inArray(users.deletionState, ["ELIGIBLE_FOR_ERASURE"])));

  if (filter.kycTiers?.length) {
    conditions.push(inArray(users.kycTier, filter.kycTiers));
  }

  const needsWallet = filter.minBalance !== undefined || filter.maxBalance !== undefined;
  if (filter.minBalance !== undefined) {
    conditions.push(gte(wallets.balance, String(filter.minBalance)));
  }
  if (filter.maxBalance !== undefined) {
    conditions.push(lte(wallets.balance, String(filter.maxBalance)));
  }

  if (filter.usdCard === "with") {
    /*
     * EXISTS rather than a join. A join would return one row per card, so a customer with three
     * cards would be counted three times and — worse — receive the broadcast three times once
     * the ids reached the fan-out.
     */
    conditions.push(
      sql`EXISTS (
        SELECT 1 FROM ${virtualCards}
         WHERE ${virtualCards.userId} = ${users.id}
           AND ${virtualCards.currency} = 'USD'
           AND ${virtualCards.status} <> 'terminated'
      )`,
    );
  }
  if (filter.usdCard === "without") {
    conditions.push(
      sql`NOT EXISTS (
        SELECT 1 FROM ${virtualCards}
         WHERE ${virtualCards.userId} = ${users.id}
           AND ${virtualCards.currency} = 'USD'
           AND ${virtualCards.status} <> 'terminated'
      )`,
    );
  }

  const where = and(...conditions);
  const scope: AudienceScope = isUnfiltered(filter) ? "all" : "filtered";

  const base = needsWallet
    ? db.select({ id: users.id }).from(users).innerJoin(wallets, eq(wallets.userId, users.id))
    : db.select({ id: users.id }).from(users);

  if (opts?.countOnly) {
    const counted = needsWallet
      ? db
          .select({ n: sql<number>`count(*)::int` })
          .from(users)
          .innerJoin(wallets, eq(wallets.userId, users.id))
      : db.select({ n: sql<number>`count(*)::int` }).from(users);
    const [row] = await counted.where(where);
    return { scope, userIds: [], total: row?.n ?? 0, description };
  }

  const rows = await base.where(where).limit(MAX_FILTERED_RECIPIENTS + 1);
  const ids = rows.map((r) => r.id);

  if (ids.length > MAX_FILTERED_RECIPIENTS) {
    /*
     * Refused rather than truncated. Sending to the first fifty thousand of a larger audience
     * is the worst outcome available: it looks like it worked, and the customers who missed out
     * are invisible.
     */
    throw new Error(
      `This filter matches more than ${MAX_FILTERED_RECIPIENTS.toLocaleString("en-NG")} customers. ` +
        `Narrow it, or send an explicit all-customers broadcast.`,
    );
  }

  return { scope, userIds: ids, total: ids.length, description };
}
