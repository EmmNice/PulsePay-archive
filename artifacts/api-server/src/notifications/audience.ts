import { and, eq, gte, inArray, isNull, lte, not, sql } from "drizzle-orm";
import { users, virtualCards, wallets } from "@workspace/db";
import { db } from "../db.js";

export interface AudienceFilter {
  userIds?: string[];
  kycTiers?: number[];
  minBalance?: number;
  maxBalance?: number;
  usdCard?: "with" | "without";
}

export type AudienceScope = "all" | "filtered" | "explicit";

export interface ResolvedAudience {
  scope: AudienceScope;
  userIds: string[];
  description: string;
}

export function isUnfiltered(filter: AudienceFilter): boolean {
  return (
    !filter.userIds?.length &&
    !filter.kycTiers?.length &&
    filter.minBalance === undefined &&
    filter.maxBalance === undefined &&
    !filter.usdCard
  );
}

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

export const MAX_FILTERED_RECIPIENTS = 50_000;

export async function resolveAudience(
  filter: AudienceFilter,
  opts?: {
    countOnly?: boolean;
    mailableOnly?: boolean;
  },
): Promise<ResolvedAudience & { total: number }> {
  const description = describeAudience(filter);

  const mailable = [
    sql`${users.email} IS NOT NULL`,
    sql`length(trim(${users.email})) > 0`,
    eq(users.isVerified, true),
    isNull(users.broadcastOptOutAt),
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

  if (filter.userIds?.length) {
    const ids = [...new Set(filter.userIds)];
    if (!opts?.mailableOnly) {
      return { scope: "explicit", userIds: ids, total: ids.length, description };
    }
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, ids), ...mailable));
    const allowed = rows.map((r) => r.id);
    return { scope: "explicit", userIds: allowed, total: allowed.length, description };
  }

  const conditions: any[] = [];
  if (opts?.mailableOnly) conditions.push(...mailable);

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
    throw new Error(
      `This filter matches more than ${MAX_FILTERED_RECIPIENTS.toLocaleString("en-NG")} customers. ` +
        `Narrow it, or send an explicit all-customers broadcast.`,
    );
  }

  return { scope, userIds: ids, total: ids.length, description };
}
