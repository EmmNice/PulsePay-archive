/**
 * What tier does the BANK say this customer is, and does it match what we grant?
 *
 * ## The two tiers are different facts
 *
 * `users.kyc_tier` is the tier PulsePay grants — it drives our own limits. The provider's tier
 * is what 9PSB have actually verified, and it drives the caps that apply at the bank. They are
 * set by different parties and they can disagree.
 *
 * In production they did, for every customer above tier 1:
 *
 *   - three customers held tier 3, granted by an admin approving a proof of address. No code
 *     path had ever sent `wallet_upgrade` with `tier: "3"`, so 9PSB had never been asked.
 *   - two held tier 2 with `identity_status = 'SIMULATED'`, granted locally because 9PSB's
 *     upgrade queue accepts a request and then never completes it.
 *
 * `wallet_enquiry` returns `data.tier` on every single call. It was parsed into a DTO field and
 * then dropped — nothing ever compared it to ours, so a five-customer discrepancy was invisible.
 *
 * ## Why this is a mirror and never a source
 *
 * Nothing here may raise or lower `users.kyc_tier`. That is deliberate: a reconciler that also
 * promotes customers is a second promotion path to keep correct, and an automatic demotion on a
 * provider read would let one bad `wallet_enquiry` response strip a customer's limits. So this
 * module records what the provider says and describes the gap. Acting on the gap is a decision
 * for an operator, with the evidence in front of them.
 */

import { eq } from "drizzle-orm";
import { virtualAccounts } from "@workspace/db";
import { db as defaultDb } from "../db";

type Database = typeof defaultDb;

/**
 * 9PSB's tier, as a number, or null when it cannot be read.
 *
 * They answer `"1"` from `wallet_enquiry` but `"tier2"` in the upgrade webhook message, and an
 * empty string when the field is absent. Both vocabularies are accepted; anything else is null
 * rather than a guess, because a mis-parsed tier would be reported as a discrepancy that does
 * not exist and would send somebody to 9PSB about nothing.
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
  /** We grant MORE than the bank has verified. The interesting one. */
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

  /*
   * Never checked and they-said-nothing are separate outcomes. Only one of them is a question
   * for 9PSB; the other is a question for us, and reporting them together would send an
   * operator to chase the wrong party.
   */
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
 * The tier the bank must already hold before a tier 3 may be granted.
 *
 * Tiers are sequential: tier 3 is the step ABOVE tier 2, not an alternative to it. The provider
 * treats them that way too — one `wallet_upgrade` endpoint serves both, and a tier 3 request is a
 * request to move a tier-2 wallet up, not a way to skip a level.
 */
export const MIN_PROVIDER_TIER_FOR_TIER3 = 2;

export type TierOrderVerdict =
  | { ok: true; providerTier: number }
  | {
      ok: false;
      /**
       * `PROVIDER_TIER_UNKNOWN` — we cannot read what the bank holds, so ordering cannot be proven.
       * `PROVIDER_BELOW_TIER_2` — the bank has not granted tier 2 yet, so tier 3 is out of order.
       */
      code: "PROVIDER_TIER_UNKNOWN" | "PROVIDER_BELOW_TIER_2";
      providerTier: number | null;
    };

/**
 * May tier 3 be granted, given what the bank currently holds?
 *
 * ## Why this gate exists
 *
 * Tier 3 was granted purely locally: an admin approved a proof of address and `users.kyc_tier`
 * became 3. Nothing looked at the bank. In production that produced customers sitting on tier 3
 * here while the bank had them on tier 1 — so they had not merely skipped a step, they had skipped
 * the ENTIRE tier 2 verification at the institution that actually holds the money.
 *
 * A tier is a claim about identity assurance. Granting the third level while the second was never
 * completed is not an ordering nicety; it means the limits attached to tier 3 rest on evidence
 * nobody checked.
 *
 * ## Fails closed
 *
 * An unreadable or unchecked provider tier BLOCKS. The alternative — treating "we could not ask"
 * as permission — makes a provider outage into a route for granting the highest tier we offer,
 * which is precisely the wrong direction to be wrong in. There is an audited override for the
 * cases a human can justify.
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
 *
 * `checkedAt` is written even when the tier is unchanged or unreadable: the timestamp is the
 * evidence that somebody asked, and without it a null tier cannot be told apart from a wallet
 * nobody has ever looked at.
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
 * Record that a real upgrade request went to the provider, and for which tier.
 *
 * Written on submission rather than on completion, because the thing worth knowing is that we
 * ASKED. "Requested tier 3 on the 14th, bank still reports tier 1" is a complete and actionable
 * sentence; without the request stamp the same row is indistinguishable from a tier nobody ever
 * asked for, which is exactly how three tier-3 customers went unnoticed.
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
 * Read the provider's tier live and store it. Returns the comparison against our own.
 *
 * `fetchLive` is injected so this is testable without a network and so the caller decides which
 * provider client to use. It returns the raw tier string exactly as the provider gave it.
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
    /*
     * A provider we cannot reach tells us nothing, and must not be recorded as "they said
     * nothing" — that would look like a wallet with no tier. The stored mirror is left exactly
     * as it was and the caller is told it is still unchecked.
     */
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
