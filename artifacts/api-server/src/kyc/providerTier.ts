/**
 * Mirror of 9PSB's tier for each wallet, compared against the tier PulsePay grants.
 *
 * `users.kyc_tier` drives our limits; the provider tier drives the bank's caps, and the two can
 * disagree. `wallet_enquiry` returns `data.tier` on every call. This module only records and
 * describes the gap. It never raises or lowers `users.kyc_tier`, because one bad provider response
 * must not change a customer's limits; acting on a gap is an operator decision.
 */

import { eq } from "drizzle-orm";
import { virtualAccounts } from "@workspace/db";
import { db as defaultDb } from "../db";

type Database = typeof defaultDb;

/**
 * 9PSB's tier as a number, or null when it cannot be read.
 * 9PSB sends `"1"` from `wallet_enquiry`, `"tier2"` in the upgrade webhook and `""` when absent.
 * Anything else is null rather than a guess, to avoid reporting a false discrepancy.
 */
export function parseProviderTier(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const m = /^\s*(?:tier)?\s*([1-3])\s*$/i.exec(String(raw));
  return m ? Number(m[1]) : null;
}

export type TierComparisonState =
  /** Nobody has read the provider's tier for this wallet yet. */
  | "unchecked"
  /** They answered, but not with anything recognisable as a tier. */
  | "unreadable"
  | "match"
  /** We grant more than the bank has verified. */
  | "ahead"
  /** The bank has verified more than we grant. Not a risk, but a customer is under-served. */
  | "behind";

export interface TierComparison {
  state: TierComparisonState;
  ourTier: number;
  providerTier: number | null;
  /** Exactly what the provider said, for the audit record and the admin screen. */
  providerRaw: string | null;
  checkedAt: Date | null;
}

export function compareTiers(input: {
  ourTier: number | null | undefined;
  providerRaw: string | null | undefined;
  checkedAt: Date | string | null | undefined;
}): TierComparison {
  const ourTier = Number(input.ourTier ?? 0);
  const providerRaw = input.providerRaw ?? null;
  const checkedAt = input.checkedAt
    ? input.checkedAt instanceof Date
      ? input.checkedAt
      : new Date(input.checkedAt)
    : null;
  const providerTier = parseProviderTier(providerRaw);

  // "Never checked" is our gap and "unreadable answer" is 9PSB's, so they are reported separately.
  if (!checkedAt && providerRaw === null) {
    return { state: "unchecked", ourTier, providerTier: null, providerRaw: null, checkedAt: null };
  }
  if (providerTier === null) {
    return { state: "unreadable", ourTier, providerTier: null, providerRaw, checkedAt };
  }
  const state: TierComparisonState =
    providerTier === ourTier ? "match" : ourTier > providerTier ? "ahead" : "behind";
  return { state, ourTier, providerTier, providerRaw, checkedAt };
}

/** The sentence an operator reads. Plain, and it never names the vendor. */
export function describeTierComparison(c: TierComparison): string {
  switch (c.state) {
    case "unchecked":
      return "The bank's tier for this wallet has not been read yet.";
    case "unreadable":
      return `The bank answered "${c.providerRaw}", which is not a tier we recognise.`;
    case "match":
      return `The bank has this wallet on tier ${c.providerTier}, the same as here.`;
    case "behind":
      return `The bank has verified tier ${c.providerTier}, above the tier ${c.ourTier} granted here. This customer is being held to lower limits than they qualify for.`;
    case "ahead":
    default:
      return `The bank has this wallet on tier ${c.providerTier}, below the tier ${c.ourTier} granted here. The bank's own limits are what apply to money moving through the account.`;
  }
}

/** Is this a gap an operator has to do something about? */
export function tierNeedsAttention(c: TierComparison): boolean {
  return c.state === "ahead" || c.state === "unreadable";
}

/**
 * The tier the bank must already hold before tier 3 may be granted.
 * Tiers are sequential, and 9PSB's `wallet_upgrade` to tier 3 moves a tier-2 wallet up.
 */
export const MIN_PROVIDER_TIER_FOR_TIER3 = 2;

export type TierOrderVerdict =
  | { ok: true; providerTier: number }
  | {
      ok: false;
      /**
       * `PROVIDER_TIER_UNKNOWN`: the bank's tier cannot be read, so ordering cannot be proven.
       * `PROVIDER_BELOW_TIER_2`: the bank has not granted tier 2 yet, so tier 3 is out of order.
       */
      code: "PROVIDER_TIER_UNKNOWN" | "PROVIDER_BELOW_TIER_2";
      providerTier: number | null;
    };

/**
 * Whether tier 3 may be granted, given the tier the bank currently holds.
 * Tier 3 requires tier 2 to be complete at the bank. Fails closed: an unreadable or unchecked
 * provider tier blocks, so a provider outage cannot grant tier 3. An audited override exists.
 */
export function mayGrantTier3(c: TierComparison): TierOrderVerdict {
  if (c.providerTier === null) {
    return { ok: false, code: "PROVIDER_TIER_UNKNOWN", providerTier: null };
  }
  if (c.providerTier < MIN_PROVIDER_TIER_FOR_TIER3) {
    return { ok: false, code: "PROVIDER_BELOW_TIER_2", providerTier: c.providerTier };
  }
  return { ok: true, providerTier: c.providerTier };
}

/** What an operator is told when the ordering refuses. Names the next step, not just the refusal. */
export function describeTierOrder(v: TierOrderVerdict): string {
  if (v.ok) return `The bank has this wallet on tier ${v.providerTier}, so tier 3 is the next step.`;
  switch (v.code) {
    case "PROVIDER_TIER_UNKNOWN":
      return "The bank's tier for this wallet could not be read, so it cannot be confirmed that tier 2 is complete. Re-check before approving.";
    case "PROVIDER_BELOW_TIER_2":
    default:
      return `The bank still has this wallet on tier ${v.providerTier}. Tier 2 has to complete at the bank before tier 3 can be granted — tiers are sequential, and approving now would skip the tier 2 verification entirely.`;
  }
}

export interface ProviderTierRow {
  providerTier: string | null;
  providerTierCheckedAt: Date | null;
  providerUpgradeRequestedTier: string | null;
  providerUpgradeRequestedAt: Date | null;
}

/**
 * Store what the provider reports for one wallet.
 * `checkedAt` is always written, so a null tier can be told apart from a wallet never checked.
 */
export async function recordProviderTier(input: {
  accountNumber: string;
  providerTier: string | null;
  db?: Database;
  now?: Date;
}): Promise<void> {
  const db = input.db ?? defaultDb;
  await db
    .update(virtualAccounts)
    .set({
      providerTier: input.providerTier,
      providerTierCheckedAt: input.now ?? new Date(),
    })
    .where(eq(virtualAccounts.accountNumber, input.accountNumber));
}

/**
 * Record that an upgrade request went to the provider, and for which tier.
 * Written on submission, so a pending request can be told apart from one never made.
 */
export async function recordUpgradeRequest(input: {
  accountNumber: string;
  tier: "2" | "3";
  db?: Database;
  now?: Date;
}): Promise<void> {
  const db = input.db ?? defaultDb;
  await db
    .update(virtualAccounts)
    .set({
      providerUpgradeRequestedTier: input.tier,
      providerUpgradeRequestedAt: input.now ?? new Date(),
    })
    .where(eq(virtualAccounts.accountNumber, input.accountNumber));
}

/**
 * Read the provider's tier live, store it, and return the comparison against ours.
 * `fetchLive` is injected and returns the raw tier string as the provider gave it.
 */
export async function refreshProviderTier(
  input: { accountNumber: string; ourTier: number | null | undefined; db?: Database; now?: Date },
  fetchLive: (accountNumber: string) => Promise<string | null>,
): Promise<TierComparison> {
  const now = input.now ?? new Date();
  let providerRaw: string | null = null;
  try {
    providerRaw = await fetchLive(input.accountNumber);
  } catch (err) {
    // An unreachable provider is not recorded as an empty tier. Leave the mirror as is and report unchecked.
    return compareTiers({ ourTier: input.ourTier, providerRaw: null, checkedAt: null });
  }
  await recordProviderTier({
    accountNumber: input.accountNumber,
    providerTier: providerRaw,
    db: input.db,
    now,
  });
  return compareTiers({ ourTier: input.ourTier, providerRaw, checkedAt: now });
}
