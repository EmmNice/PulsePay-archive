/**
 * Transaction Limits — SINGLE SOURCE OF TRUTH
 * ============================================
 *
 * Every tier limit in PulsePay is defined here and nowhere else. Before this
 * module the same numbers were duplicated in four places that had already
 * drifted apart:
 *
 *   - kyc.ts KYC_TIERS                     (daily + balance, Tier 2 daily wrong)
 *   - handleInboundWebhook.ts KYC_BALANCE_CAPS
 *   - routes.ts ADMIN_BALANCE_CAPS         (plus a stray `?? 50_000` default)
 *   - routes.ts TIER_DAILY_LIMITS / TIER_BALANCE_LIMITS  (dead, never read)
 *
 * A limit that is written down in four places is not a limit, it is four
 * different limits. All four now derive from `TIER_LIMITS` below.
 *
 * Three distinct caps per tier:
 *   perTransaction — largest single debit allowed
 *   daily          — total debits allowed in a rolling 24-hour window
 *   balanceCap     — largest balance the wallet may ever hold
 *
 * `perTransaction` did not exist anywhere in the codebase before this module.
 */

import { sql, and, eq, gte, inArray, ne, notInArray } from "drizzle-orm";
import { cardSettings, transactions, users, wallets } from "@workspace/db";
import { db } from "./db";
import { evaluateTransferHold } from "./transferHold";
import { PND_CUSTOMER_MESSAGE } from "./pnd";

/** Marker for "no ceiling". Comparisons work naturally; never rendered raw to users. */
export const UNLIMITED = Number.POSITIVE_INFINITY;

export type KycTier = 0 | 1 | 2 | 3;

export interface TierLimits {
  readonly label: string;
  readonly perTransaction: number;
  readonly daily: number;
  readonly balanceCap: number;
}

/* -------------------------------------------------------------------------- */
/* The tier system                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Every tier PulsePay understands, in order.
 *
 * `TIER_3_PREMIUM` is a TIER. Not a plan, not a subscription, not an add-on, and not a grant layered
 * over another tier. It is a member of this ordered set, stored in the same column as the others and
 * understood by the same enforcement code. See docs/tier-system.md.
 *
 * ## Why this exists at all, when there was already a tier
 *
 * Premium used to be a per-customer GRANT: three columns on `users` that `applyPremiumVip` layered
 * over Tier 3's limits, gated on `tier === 3`. Within a day of a real tier change that produced a
 * customer-visible defect — the account had been reconciled from Tier 3 to Tier 2, the grant row
 * stayed, and one part of the product said "Ultimate, ₦5,000,000" while the money path enforced Tier
 * 2. The screen was fixed by making it ask the money path's question; the shape underneath was still
 * two concepts for one fact, and two concepts can disagree.
 *
 * A tier cannot disagree with itself. That is the whole argument for this being a tier.
 *
 * ## Ordered, and the order is the point
 *
 * Comparisons are on `TIER_RANK`, never on the string. A tier system whose members cannot be
 * compared invites `tier === "TIER_3"` checks that silently exclude Premium — which would be a
 * customer with HIGHER standing being refused something Tier 3 may do.
 */
export const TIER_CODES = ["TIER_0", "TIER_1", "TIER_2", "TIER_3", "TIER_3_PREMIUM"] as const;

export type TierCode = (typeof TIER_CODES)[number];

/**
 * Position in the order. Use this for every comparison.
 *
 * Premium ranks above Tier 3 because it is above Tier 3. It is NOT called rank 4 anywhere a customer
 * or a provider can see, and it is deliberately not a fourth value of `kyc_tier` — that column is
 * sent to 9PSB, who have no such concept.
 */
export const TIER_RANK: Readonly<Record<TierCode, number>> = {
  TIER_0: 0,
  TIER_1: 1,
  TIER_2: 2,
  TIER_3: 3,
  TIER_3_PREMIUM: 4,
} as const;

/** True when `a` permits at least as much as `b`. */
export function tierAtLeast(a: TierCode, b: TierCode): boolean {
  return TIER_RANK[a] >= TIER_RANK[b];
}

/**
 * The provider-verified level (0–3) as a tier code.
 *
 * This is the adapter between the two facts the system holds: `users.kyc_tier` is what 9PSB
 * verified, and the tier code is what PulsePay allows. An account with no internal tier set follows
 * its provider tier, which is why this mapping has to exist and why it can never produce
 * `TIER_3_PREMIUM` — no provider verification grants Premium. Premium is PulsePay's decision.
 */
export function tierCodeFromLevel(level: number | null | undefined): TierCode {
  const n = normalizeTier(level);
  return (["TIER_0", "TIER_1", "TIER_2", "TIER_3"] as const)[n];
}

/**
 * The provider level a tier code corresponds to, for the fields 9PSB and the card issuer are shown.
 *
 * Premium maps to 3, because that is the verification standing behind it. Anything that reports a
 * tier NUMBER outward goes through here rather than parsing the code, so no provider ever receives a
 * 4.
 */
export function tierLevelOf(code: TierCode): KycTier {
  return code === "TIER_3_PREMIUM" ? 3 : (TIER_RANK[code] as KycTier);
}

/**
 * Read a stored tier code, tolerating anything.
 *
 * Returns null rather than a default for an unrecognised value, and every caller treats null as "no
 * internal tier set, follow the provider" — never as Tier 0. A column that has picked up a typo or a
 * value from a future version must not silently become the strictest tier and freeze a customer's
 * money; it must read as absent, which is the state the account was in before anybody set it.
 *
 * Case and surrounding whitespace are forgiven because this is a `text` column with no enum
 * constraint at the database level, by choice: an enum type would need a migration to add a tier,
 * and the catalogue of tiers is exactly the thing most likely to grow.
 */
export function parseTierCode(raw: string | null | undefined): TierCode | null {
  const value = String(raw ?? "").trim().toUpperCase();
  if (!value) return null;
  return (TIER_CODES as readonly string[]).includes(value) ? (value as TierCode) : null;
}

/**
 * Authoritative tier limits.
 *
 * "Maximum single/allowed spend limit" in the product spec is enforced as BOTH
 * a per-transaction and a rolling-24h ceiling at the same value. That is the
 * strictest reading consistent with the wording: a Tier 1 customer can neither
 * push a single debit above ₦50,000 nor exceed ₦50,000 across a day. Enforcing
 * only the daily total (the previous behaviour) satisfies "allowed spend" but
 * silently ignores "single".
 */
export const TIER_LIMITS_BY_CODE: Readonly<Record<TierCode, TierLimits>> = {
  TIER_0: { label: "Basic",    perTransaction: 3_000,  daily: 3_000,  balanceCap: 20_000 },
  TIER_1: { label: "Standard", perTransaction: 50_000, daily: 50_000, balanceCap: 300_000 },
  /*
   * Tier 2 daily raised from ₦100,000 to ₦200,000.
   *
   * ₦100,000 was too strict, and the mistake was a conflation of two different
   * regulated numbers. CBN's revised mobile-money limits put KYC level 2 at a
   * ₦200,000 daily CUMULATIVE transaction limit against a ₦500,000 cumulative
   * balance — which is the pairing our ₦500,000 balanceCap already came from. The
   * ₦100,000 figure is the maximum SINGLE deposit for a tier 2 account, i.e. a
   * per-transaction cap, and it is kept as exactly that.
   *
   * So the two caps are deliberately no longer equal at this tier: ₦100,000 in one
   * go, ₦200,000 across a rolling day. Every other tier keeps a single value for
   * both because no separate single-transaction figure is published for them.
   *
   * The effect of the old value on real customers: a Tier 2 user who had sent
   * ₦100,000 was refused for the rest of the day at half the allowance they were
   * entitled to, and told to "complete Tier 3 verification" to fix a limit that was
   * already theirs.
   */
  TIER_2: { label: "Pro",    perTransaction: 100_000,   daily: 200_000,   balanceCap: 500_000 },
  /*
   * Tier 3 is "Premium" to customers, and its daily allowance is ₦2,000,000 — NOT the ₦5,000,000
   * regulatory ceiling below it. The ceiling is the most an operator may configure; this is what is
   * actually enforced. ₦5,000,000 belongs to the tier below.
   */
  TIER_3: { label: "Premium", perTransaction: 2_000_000, daily: 2_000_000, balanceCap: 5_000_000 },
  /*
   * Tier 3 Premium — ₦5,000,000 a day, and no ceiling on the balance.
   *
   * Exactly `REGULATORY_TIER_CEILINGS[3]`, the licensed maximum for a fully verified individual, so
   * this tier sits at the top of the envelope PulsePay may operate in and not a naira above it. The
   * clamp against that ceiling is still applied on read, so neither a configured value nor a bad row
   * can put an unlicensed limit on the money path.
   *
   * The LABEL is "Ultimate" while the tier is `TIER_3_PREMIUM`. Tier 3 is already called "Premium" to
   * customers, so two things called Premium in one list would be unreadable — the code carries the
   * name the brief uses, and the customer-facing word stays the one they already know.
   *
   * `balanceCap: UNLIMITED` replaces what `premium_vip_balance_uncapped` used to express. It is the
   * same entitlement, held as a property of a tier instead of as a row that could outlive the tier it
   * was granted against — which is precisely how a Tier 2 account came to be shown a ₦5,000,000 limit.
   */
  TIER_3_PREMIUM: {
    label: "Ultimate",
    perTransaction: 5_000_000,
    daily: 5_000_000,
    balanceCap: UNLIMITED,
  },
} as const;

/**
 * The same table indexed by the provider level, for every caller that still holds a number.
 *
 * DERIVED, not a second copy. This was the canonical table and is now a projection of the one above,
 * so the two cannot drift — the reason being that a numeric table is unable to express Premium at
 * all, and a system with one table that can and one that cannot would answer differently depending
 * on which a caller happened to reach for.
 *
 * Level 3 maps to `TIER_3`, never to Premium: a provider verification grants Tier 3, and Premium is
 * PulsePay's own decision on top of it.
 */
export const TIER_LIMITS: Readonly<Record<KycTier, TierLimits>> = {
  0: TIER_LIMITS_BY_CODE.TIER_0,
  1: TIER_LIMITS_BY_CODE.TIER_1,
  2: TIER_LIMITS_BY_CODE.TIER_2,
  3: TIER_LIMITS_BY_CODE.TIER_3,
} as const;

/** Limits for a tier code. The single entry point once a caller holds a code. */
export function tierLimitsFor(code: TierCode): TierLimits {
  return TIER_LIMITS_BY_CODE[code];
}

/**
 * The highest value an operator may configure per tier.
 *
 * Regulatory ceilings, not defaults. They exist because the settings introduced
 * below could otherwise widen a limit past what PulsePay is licensed to allow, and
 * a misconfigured limit is not a UX problem — it is unlicensed money movement,
 * discovered by an examiner rather than by us.
 *
 * Tier 3's daily ceiling is the ₦5,000,000 cumulative figure, which is ABOVE our
 * ₦2,000,000 default. That is deliberate: raising it becomes a compliance decision
 * that needs no deploy, and lowering any limit is always available.
 */
export const REGULATORY_TIER_CEILINGS: Readonly<
  Record<KycTier, { perTransaction: number; daily: number }>
> = {
  0: { perTransaction: 3_000, daily: 3_000 },
  1: { perTransaction: 50_000, daily: 50_000 },
  2: { perTransaction: 100_000, daily: 200_000 },
  3: { perTransaction: 5_000_000, daily: 5_000_000 },
} as const;

/**
 * Settings keys an operator may set, one per tier per cap.
 *
 * Stored in `card_settings`, which is the de-facto application settings table
 * despite its name — `fx_base_rate` and every card fee already live there, so a
 * second key/value table would mean two places to look for "what is configured".
 *
 * Only `perTransaction` and `daily` are configurable. `balanceCap` deliberately is
 * NOT: it is enforced on the inbound credit path through the synchronous
 * `balanceCapFor`, and exposing a knob that silently does nothing on that path is
 * worse than exposing no knob at all.
 */
export function tierLimitSettingKey(tier: KycTier, cap: "per_txn" | "daily"): string {
  return `tier_${tier}_${cap}_limit_ngn`;
}

export const TIER_LIMIT_SETTING_KEYS: readonly string[] = ([0, 1, 2, 3] as KycTier[]).flatMap(
  (tier) => [tierLimitSettingKey(tier, "per_txn"), tierLimitSettingKey(tier, "daily")],
);

/**
 * Validate one operator-supplied limit.
 *
 * Returns the accepted number, or an explanation of the refusal. Refuses anything
 * above the regulatory ceiling and anything non-positive — a zero would read as
 * "unlimited" to a careless reader of the comparison while actually freezing every
 * payment on that tier.
 */
export function validateTierLimit(
  tier: KycTier,
  cap: "perTransaction" | "daily",
  value: number,
): { ok: true; value: number } | { ok: false; reason: string } {
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, reason: "must be a positive amount in naira" };
  }
  const ceiling = REGULATORY_TIER_CEILINGS[tier][cap];
  if (value > ceiling) {
    return {
      ok: false,
      reason:
        `exceeds the regulatory ceiling of ${formatLimit(ceiling)} for Tier ${tier}. ` +
        `This limit cannot be raised from the admin console — it needs a licence change, not a setting.`,
    };
  }
  return { ok: true, value: Math.floor(value) };
}

/** True when this settings key configures a tier limit. */
export function isTierLimitSettingKey(key: string): boolean {
  return TIER_LIMIT_SETTING_KEYS.includes(key);
}

/**
 * Validate a tier-limit setting by key, in the shape the admin settings route uses.
 *
 * Mirrors `cardFx.validateFxSetting` deliberately: these keys go through the existing
 * `PATCH /api/admin/card-settings/:key`, which is already super-admin gated, already
 * writes an audit entry naming the old and new value, and already refuses unknown
 * keys. A second endpoint for "the other kind of money setting" would duplicate all
 * three and inevitably drift from them.
 */
export function validateTierLimitSetting(
  key: string,
  value: unknown,
): { ok: true } | { ok: false; error: string } {
  const match = /^tier_([0-3])_(per_txn|daily)_limit_ngn$/.exec(key);
  if (!match) return { ok: false, error: `"${key}" is not a tier limit setting.` };

  const tier = Number(match[1]) as KycTier;
  const cap = match[2] === "daily" ? ("daily" as const) : ("perTransaction" as const);
  const parsed = Number.parseFloat(String(value).trim());

  const checked = validateTierLimit(tier, cap, parsed);
  if (checked.ok) return { ok: true };
  return {
    ok: false,
    error:
      `Tier ${tier} ${cap === "daily" ? "daily" : "per-transaction"} limit ${checked.reason}` +
      ` (regulatory ceiling: ${formatLimit(REGULATORY_TIER_CEILINGS[tier][cap])}).`,
  };
}

/**
 * The limits actually in force, defaults overlaid with operator settings.
 *
 * Read fresh on every call, matching `getFxConfig` and `cardFailurePolicy`: a
 * cached limit is a limit that keeps applying after compliance has changed it,
 * which during an incident is exactly the wrong behaviour.
 *
 * Never throws. A settings table that cannot be read falls back to the defaults
 * rather than to "no limit" — the whole module fails closed, and a limit check that
 * cannot consult its configuration must not become permissive.
 */
export async function effectiveTierLimits(
  exec: Executor,
  opts?: {
    /**
     * Set when `exec` is a transaction that must survive this read failing.
     *
     * In Postgres, ONE failed statement aborts the entire transaction — every
     * subsequent statement returns "current transaction is aborted". So a plain
     * try/catch around a read inside the debit transaction does not achieve what it
     * looks like it achieves: the catch runs, the defaults are chosen, and then the
     * debit fails anyway on a poisoned transaction. The fallback would be dead code
     * that reads as a safety net.
     *
     * A savepoint is the only way to make the read genuinely recoverable in-place.
     * This was caught by tests whose schema had no `card_settings` table: nine of
     * them failed with "Failed query: UPDATE wallets" — the UPDATE, not the SELECT,
     * which is precisely the poisoning.
     */
    inTransaction?: boolean;
  },
): Promise<Readonly<Record<KycTier, TierLimits>>> {
  const merged: Record<KycTier, TierLimits> = {
    0: { ...TIER_LIMITS[0] },
    1: { ...TIER_LIMITS[1] },
    2: { ...TIER_LIMITS[2] },
    3: { ...TIER_LIMITS[3] },
  };

  const SAVEPOINT = "pulsepay_tier_limits";
  if (opts?.inTransaction) {
    try {
      await (exec as any).execute(sql.raw(`SAVEPOINT ${SAVEPOINT}`));
    } catch {
      // No savepoint means no protected read. Use the defaults rather than risk
      // aborting a transaction that is about to move money.
      return merged;
    }
  }

  try {
    const rows = await exec
      .select({ key: cardSettings.key, value: cardSettings.value })
      .from(cardSettings)
      .where(inArray(cardSettings.key, [...TIER_LIMIT_SETTING_KEYS]));

    if (opts?.inTransaction) {
      await (exec as any).execute(sql.raw(`RELEASE SAVEPOINT ${SAVEPOINT}`));
    }

    for (const row of rows) {
      const match = /^tier_([0-3])_(per_txn|daily)_limit_ngn$/.exec(row.key);
      if (!match) continue;
      const tier = Number(match[1]) as KycTier;
      const cap = match[2] === "daily" ? ("daily" as const) : ("perTransaction" as const);
      const parsed = Number.parseFloat(row.value);
      // Re-validated on READ, not only on write. A value that reached the table by
      // another route — a hand-run UPDATE, a restored dump, a migration — must not be
      // able to widen a limit past the ceiling just because it skipped the API.
      const checked = validateTierLimit(tier, cap, parsed);
      if (checked.ok) merged[tier] = { ...merged[tier], [cap]: checked.value };
      else {
        console.error(
          `[Limits] ignoring configured ${row.key}="${row.value}" — ${checked.reason}`,
        );
      }
    }
  } catch (err) {
    console.error(
      `[Limits] could not read configured tier limits, using defaults: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    if (opts?.inTransaction) {
      /*
       * Unpoison the transaction so the caller's debit can still proceed under the
       * default limits. Defaults are the SAFE direction here: every one of them is at
       * or below its regulatory ceiling, so falling back can only ever be as strict or
       * stricter than what an operator configured.
       */
      await (exec as any)
        .execute(sql.raw(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`))
        .catch(() => {});
    }
  }

  return merged;
}

// ── Account type ────────────────────────────────────────────────────────────

export type AccountType = "INDIVIDUAL" | "BUSINESS";

/**
 * A VERIFIED business account has no PulsePay-imposed ceiling on what it may
 * hold or move.
 *
 * "Unlimited" here means exactly one thing: these three numbers do not constrain
 * the account. It does NOT mean unchecked. A business payment still passes
 * through, in order:
 *
 *   - the fraud engine (`fraud/engine.ts`), which never consults tier or account
 *     type, so a business moving ₦50m is scored the same way as anyone else —
 *     within its limits and still capable of structuring
 *   - `enforceComplianceLimits`, which refuses a BLOCKED account
 *   - the balance check in the debit itself, which is arithmetic, not policy
 *   - the provider's own ceilings, which are not ours to raise
 *   - every admin control: suspension, restriction, service toggles
 *
 * Only the tier ceiling is lifted. Nothing else is.
 */
export const BUSINESS_LIMITS: TierLimits = {
  label: "Business Account",
  perTransaction: UNLIMITED,
  daily: UNLIMITED,
  balanceCap: UNLIMITED,
} as const;

export function normalizeAccountType(raw: string | null | undefined): AccountType {
  return String(raw ?? "").toUpperCase() === "BUSINESS" ? "BUSINESS" : "INDIVIDUAL";
}

/**
 * The limits that actually apply to an account.
 *
 * A business account is unlimited only once it is VERIFIED. An unverified
 * applicant is still an individual on individual limits — otherwise merely
 * *claiming* to be a business would lift every ceiling, which is precisely the
 * self-service escalation the brief rules out.
 */
/**
 * The tier a customer is actually on.
 *
 * `effective_tier` when PulsePay has set one, otherwise the provider tier. This is the ONE resolution
 * of "what tier is this customer", and every limit decision goes through it — which is what stops the
 * two facts the system holds from being compared in two different ways in two different places.
 *
 * A row that does not carry `effectiveTier` at all resolves to the provider tier, so a caller that has
 * not yet added the column to its SELECT keeps behaving exactly as it did. That is deliberate: it
 * makes the switchover incremental and makes a forgotten SELECT fail SAFE — towards the provider tier,
 * never towards a higher one.
 */
export interface TieredRow {
  kycTier?: number | null;
  /** One of the tier codes. NULL/absent/unrecognised ⇒ follow `kycTier`. */
  effectiveTier?: string | null;
}

export function effectiveTierOf(row: TieredRow | null | undefined): TierCode {
  return parseTierCode(row?.effectiveTier) ?? tierCodeFromLevel(row?.kycTier);
}

export function limitsFor(input: {
  tier: number | null | undefined;
  /**
   * The internal tier, when the caller has read it. Takes precedence over `tier`.
   *
   * Optional so every existing caller compiles and behaves unchanged; supplying it is what switches a
   * path onto the tier system. See `effectiveTierOf`.
   */
  effectiveTier?: string | null;
  accountType?: string | null;
  /**
   * The configured table from `effectiveTierLimits`. Omitted falls back to the
   * compiled defaults, which keeps every existing synchronous caller — and the pure
   * unit tests — working unchanged.
   */
  configured?: Readonly<Record<KycTier, TierLimits>>;
  /**
   * An approved Premium VIP grant for THIS customer. Omitted or null means none, which
   * is every account that has not been through the upgrade review.
   */
  premiumVip?: PremiumVipGrant | null;
}): TierLimits {
  if (normalizeAccountType(input.accountType) === "BUSINESS") return BUSINESS_LIMITS;

  const code = effectiveTierOf({ kycTier: input.tier, effectiveTier: input.effectiveTier });

  /*
   * ── TIER 3 PREMIUM IS A TIER, SO IT ANSWERS HERE AND NOT THROUGH THE GRANT ───
   *
   * Clamped to the regulatory ceiling on the way out, exactly as the grant was. The clamp is on READ
   * for the same reason it always was: a stored or configured value is data, and data can be wrong in
   * a direction that puts an unlicensed ceiling on the money path. `TIER_3_PREMIUM` is defined AT the
   * ceiling, so this clamp is a no-op today and is kept because a future edit to the table must not be
   * able to quietly exceed the licence.
   *
   * The legacy grant is not consulted for this tier. It cannot add anything — Premium already sits at
   * the licensed maximum — and consulting it would reintroduce the two-answers problem this replaces.
   *
   * Operator-configured limits (`configured`) are per NUMERIC tier and so have no row for Premium.
   * That is a real limitation and it is stated rather than hidden: Premium's limits are not
   * operator-tunable yet. When they need to be, the settings keys grow a Premium member — the tier
   * table is already keyed by code, which is the half that would have been hard.
   */
  if (code === "TIER_3_PREMIUM") {
    const premium = TIER_LIMITS_BY_CODE.TIER_3_PREMIUM;
    const ceiling = REGULATORY_TIER_CEILINGS[3];
    return {
      label: premium.label,
      perTransaction: Math.min(premium.perTransaction, ceiling.perTransaction),
      daily: Math.min(premium.daily, ceiling.daily),
      balanceCap: premium.balanceCap,
    };
  }

  const tier = tierLevelOf(code);
  const base = (input.configured ?? TIER_LIMITS)[tier];
  /*
   * The legacy grant, still honoured for accounts that hold one and have no internal tier set.
   *
   * Transitional, and the end state is named so this does not become permanent: once every enforcement
   * path reads `effective_tier` and the migration has promoted the in-effect grants, this call has no
   * remaining subject and `applyPremiumVip` can go. Until then removing it would silently drop the
   * ₦5,000,000 limit of anybody the migration has not reached, which is the wrong direction to be
   * wrong in.
   */
  return applyPremiumVip(base, tier, input.premiumVip);
}

/**
 * A per-user ceiling granted by an administrator after review.
 *
 * Naira, not kobo, to match `TierLimits` — this value is compared against `amount` in
 * `evaluateSpend`, which is naira throughout.
 */
export interface PremiumVipGrant {
  dailyNgn?: number | null;
  perTxnNgn?: number | null;
  balanceUncapped?: boolean | null;
}

/**
 * Layer an approved grant over the tier's limits.
 *
 * ## Three rules, each of which exists to stop a specific way this could go wrong
 *
 * **Tier 3 only.** A grant is issued off the back of Tier 3 identity and address
 * verification, so it must not survive the customer's tier being *reduced* — if compliance
 * demotes an account, the elevated ceiling has to go with it. Gating on the tier at read
 * time rather than trusting the stored grant means a demotion is effective immediately and
 * needs no second write to clean up.
 *
 * **Clamped to the regulatory ceiling.** `REGULATORY_TIER_CEILINGS[3]` is the licensed
 * envelope, and a stored grant is data — which means a bad admin input, a bad migration or
 * a corrupted row could otherwise put an unlicensed ceiling onto the money path. Clamping
 * on READ makes the licence the binding constraint no matter what is in the column.
 *
 * **Only ever raises.** `Math.max` against the tier's own limit, so a grant can never be
 * used to quietly restrict somebody below their tier — restriction has its own machinery
 * (`pnd_restricted_at`, `is_manually_locked`, holds) which is visible, auditable and
 * reversible. A limit that silently shrank via this path would be invisible to all of it.
 */
export function applyPremiumVip(
  base: TierLimits,
  tier: KycTier,
  grant: PremiumVipGrant | null | undefined,
): TierLimits {
  if (!grant || tier !== 3) return base;

  const ceiling = REGULATORY_TIER_CEILINGS[3];
  const raise = (granted: number | null | undefined, current: number, cap: number): number => {
    const value = Number(granted);
    if (!Number.isFinite(value) || value <= 0) return current;
    return Math.max(current, Math.min(value, cap));
  };

  const daily = raise(grant.dailyNgn, base.daily, ceiling.daily);
  const perTransaction = raise(grant.perTxnNgn, base.perTransaction, ceiling.perTransaction);
  const balanceCap = grant.balanceUncapped ? UNLIMITED : base.balanceCap;

  // Unchanged in every respect means the same object, so `limitsFor` keeps returning the
  // shared frozen table for the overwhelming majority of accounts.
  if (daily === base.daily && perTransaction === base.perTransaction && balanceCap === base.balanceCap) {
    return base;
  }

  return { label: ACCOUNT_UPGRADE_LABEL, perTransaction, daily, balanceCap };
}

/**
 * What a granted account is called.
 *
 * Tier 2 is "Pro" and Tier 3 is "Premium", so this is deliberately neither: the grant is not a
 * tier and must not read like one in a receipt or a limit error. It is an entitlement layered on
 * top of Tier 3.
 */
export const ACCOUNT_UPGRADE_LABEL = TIER_LIMITS_BY_CODE.TIER_3_PREMIUM.label;

/**
 * @deprecated Use {@link ACCOUNT_UPGRADE_LABEL}. Kept as an alias only so an import that has not
 * been updated fails loudly at review rather than silently printing the old name to a customer.
 */
export const PREMIUM_VIP_LABEL = ACCOUNT_UPGRADE_LABEL;

/**
 * The minimum tier that may hold a Premium VIP grant.
 *
 * Lives here, with the limits, rather than in `limitUpgrade.ts` — that module opens a database
 * connection at import, and a constant describing policy should be readable without one. It is
 * also the value `applyPremiumVip` gates on, so keeping the two together is what stops the gate
 * and the workflow disagreeing about who qualifies.
 *
 * The brief phrases this as `user.kyc_level === 'TIER_3'`; there is no such field — the tier is
 * `users.kyc_tier`, an integer 0–3 — so this is the same rule against the column that exists.
 * `>=` rather than `===` so introducing a tier 4 does not lock out the customers most likely to
 * want the upgrade.
 */
export const MIN_TIER_FOR_UPGRADE = 3;

/**
 * What approval grants.
 *
 * ₦5,000,000 is not an arbitrary figure: it is exactly `REGULATORY_TIER_CEILINGS[3]`, the licensed
 * maximum for a fully verified individual. Approval therefore lifts a customer to the top of the
 * envelope PulsePay is permitted to operate in, and `applyPremiumVip` clamps against the same
 * constant on read — so the grant and the clamp cannot drift apart, and no stored value can put
 * an unlicensed ceiling on the money path.
 */
export const PREMIUM_VIP_GRANT = {
  dailyNgn: REGULATORY_TIER_CEILINGS[3].daily,
  perTxnNgn: REGULATORY_TIER_CEILINGS[3].perTransaction,
  balanceUncapped: true,
} as const;

/** Reads a `numeric` column into the naira number `limitsFor` expects. Null-safe. */
export function premiumVipGrantFrom(row: {
  premiumVipDailyNgn?: string | number | null;
  premiumVipPerTxnNgn?: string | number | null;
  premiumVipBalanceUncapped?: boolean | null;
}): PremiumVipGrant | null {
  const daily = row.premiumVipDailyNgn === null || row.premiumVipDailyNgn === undefined
    ? null
    : Number(row.premiumVipDailyNgn);
  const perTxn = row.premiumVipPerTxnNgn === null || row.premiumVipPerTxnNgn === undefined
    ? null
    : Number(row.premiumVipPerTxnNgn);
  const uncapped = row.premiumVipBalanceUncapped === true;
  if (daily === null && perTxn === null && !uncapped) return null;
  return { dailyNgn: daily, perTxnNgn: perTxn, balanceUncapped: uncapped };
}

/**
 * The `effectiveLimits` block every user-serialising endpoint returns.
 *
 * ## Why this is a function and not three inline copies
 *
 * This is how "Ultimate" reaches the customer: `limitsFor` with the grant returns
 * `label: "Ultimate"` and the ₦5,000,000 figures, and the ordinary tier row for everyone else. The
 * clients prefer this over their local `TIER_DISPLAY`/`TIER_LABELS` table precisely because a
 * hardcoded table cannot know about a per-customer grant.
 *
 * It was built inline on `GET /api/auth/user` only — and the mobile app hydrates its user from
 * `GET /api/auth/me` and from the login response, neither of which had it. So on mobile
 * `effectiveLimits` was ALWAYS undefined, every screen silently fell back to the tier table, and a
 * customer holding the Ultimate grant read "Tier 3 · Premium" on their account screen while the
 * limit-upgrade screen (which asks a different endpoint) correctly said "Your account is Ultimate".
 * Deriving it in one place is what stops the three endpoints disagreeing again.
 *
 * `balanceCap` is serialised as `null` when uncapped: JSON turns Infinity into null anyway, and null
 * is what the clients already read as "No limit".
 */
export function effectiveLimitsPayload(row: {
  kycTier?: number | null;
  /**
   * The internal tier, when the caller has read it.
   *
   * This is what makes every screen show the tier that is actually ENFORCED. The whole reason this
   * function exists is that three endpoints disagreed about a customer's label and ceilings; a screen
   * reading the provider tier while the money path reads the internal one would be the same defect in
   * a new place.
   */
  effectiveTier?: string | null;
  accountType?: string | null;
  premiumVipDailyNgn?: string | number | null;
  premiumVipPerTxnNgn?: string | number | null;
  premiumVipBalanceUncapped?: boolean | null;
}): { label: string; perTransaction: number; daily: number; balanceCap: number | null } {
  const effective = limitsFor({
    tier: row.kycTier,
    effectiveTier: row.effectiveTier,
    accountType: row.accountType,
    premiumVip: premiumVipGrantFrom(row),
  });
  return {
    label: effective.label,
    perTransaction: effective.perTransaction,
    daily: effective.daily,
    balanceCap: Number.isFinite(effective.balanceCap) ? effective.balanceCap : null,
  };
}

/**
 * CBN device-change rule: for 24 hours after switching devices a flat
 * ₦20,000 ceiling applies, overriding the tier limits when it is stricter.
 */
export const CBN_REACTIVATION_DAILY_LIMIT = 20_000;

/** Clamp any stored tier value into the valid range. Defends against bad/legacy data. */
export function normalizeTier(raw: number | null | undefined): KycTier {
  const n = Math.floor(Number(raw ?? 0));
  if (!Number.isFinite(n) || n < 0) return 0;
  if (n > 3) return 3;
  return n as KycTier;
}

export function getTierLimits(raw: number | null | undefined): TierLimits {
  return TIER_LIMITS[normalizeTier(raw)];
}

/** Naira formatting that renders UNLIMITED as words rather than "∞". */
export function formatLimit(value: number): string {
  if (!Number.isFinite(value)) return "No limit";
  return `₦${value.toLocaleString("en-NG")}`;
}

/**
 * Balance cap for a tier, used by every credit path.
 * Returns `undefined` when uncapped so it can be passed straight to
 * `creditWallet`'s optional `capLimit`.
 */
export function balanceCapFor(
  raw: number | null | undefined,
  accountType?: string | null,
  premiumVip?: PremiumVipGrant | null,
  /** The internal tier, when the caller has read it. Takes precedence over `raw`. */
  effectiveTier?: string | null,
): number | undefined {
  const cap = limitsFor({ tier: raw, effectiveTier, accountType, premiumVip }).balanceCap;
  /*
   * `undefined` is how every caller spells "no ceiling" — `creditWallet({capLimit})` skips
   * the check when it is absent. So an uncapped Premium VIP grant returns undefined here
   * for exactly the same reason a BUSINESS account does, and no credit path needed changing.
   */
  return Number.isFinite(cap) ? cap : undefined;
}

// ── Daily spend measurement ──────────────────────────────────────────────────

/**
 * Debits that PulsePay levies, rather than spending the customer chose to do.
 *
 * A daily transaction limit is a promise about how much the customer may move.
 * Charging our own fees against that allowance quietly shrinks it: a customer
 * who broke a vault would find their remaining daily headroom reduced by our
 * penalty, and a card maintenance fee could contribute to a "daily limit
 * reached" error on a transfer the customer had every right to make.
 *
 * These rows still appear on the statement and still move the balance. They
 * simply do not consume the customer's allowance.
 */
export const PLATFORM_FEE_TYPES = [
  "vault_break_penalty",
  "card_maintenance_fee",
  "card_issuance_fee",
  "card_failed_txn_fee",
  "card_fee_recovery",
  "card_reversal_recovery",
  "kyc_lookup_fee",
] as const;

/**
 * Movements between two balances the same customer already owns.
 *
 * A daily transaction limit is a promise about how much money the customer may
 * MOVE — out, to somebody else. Putting naira into their own vault does not move
 * it anywhere: it is still theirs, still on PulsePay, and comes straight back out
 * when they withdraw.
 *
 * `vault_deposit` was counted as spend and never checked against the limit, which
 * is the worst of both: saving quietly shrank the headroom available for real
 * payments, while the deposit itself could be any size. Excluding it settles the
 * inconsistency in the direction that is actually correct, and can only widen a
 * customer's allowance — it cannot cause a refusal that did not happen before.
 *
 * `card_funding` is deliberately NOT here. Money on a card is spendable at any
 * merchant in the world without passing through PulsePay again, so it leaves our
 * view and must count.
 */
export const INTERNAL_MOVEMENT_TYPES = ["vault_deposit"] as const;

/**
 * Rows that count against a wallet's daily SPEND.
 *
 * An internal PulsePay→PulsePay transfer is written as a double entry where
 * BOTH legs carry `fromWalletId = sender`. Summing on `fromWalletId` alone
 * therefore counted every P2P transfer twice against the sender and never once
 * against the recipient. Excluding the `transfer_in` leg fixes both halves.
 *
 * Expressed via `type` rather than `direction` so it is also correct for rows
 * written before `direction` was populated — no backfill required. This mirrors
 * `DatabaseStorage.walletStatementScope`, which established the convention.
 */
export function dailySpendScope(walletId: number, since: Date) {
  return and(
    eq(transactions.fromWalletId, walletId),
    ne(transactions.type, "transfer_in"),
    notInArray(transactions.type, [...PLATFORM_FEE_TYPES, ...INTERNAL_MOVEMENT_TYPES]),
    eq(transactions.status, "completed"),
    gte(transactions.createdAt, since),
  );
}

export function rolling24hStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - 24 * 60 * 60 * 1000);
}

type Executor = Pick<typeof db, "select">;

/** Total spent by a wallet in the rolling 24-hour window. */
export async function sumDailySpend(
  exec: Executor,
  walletId: number,
  now: Date = new Date(),
): Promise<number> {
  const [row] = await exec
    .select({ total: sql<string>`coalesce(sum(${transactions.amount}), '0')` })
    .from(transactions)
    .where(dailySpendScope(walletId, rolling24hStart(now)));
  const parsed = parseFloat(row?.total ?? "0");
  return Number.isFinite(parsed) ? parsed : 0;
}

// ── Decision ────────────────────────────────────────────────────────────────

export interface SpendRejection {
  code:
    | "KYC_PER_TRANSACTION_LIMIT_EXCEEDED"
    | "KYC_DAILY_LIMIT_EXCEEDED"
    | "CBN_REACTIVATION_LIMIT"
    /** Outgoing money is restricted after repeated wrong PIN entries. */
    | "TRANSFERS_RESTRICTED"
    /** A cool-off hold is in force after a sensitive credential change. */
    | "TRANSFER_HOLD_ACTIVE"
    /** Too many payments in the last hour. */
    | "VELOCITY_HOURLY_COUNT_EXCEEDED"
    /** Too much money in the last hour. */
    | "VELOCITY_HOURLY_AMOUNT_EXCEEDED"
    /** Too many payments in the rolling day. */
    | "VELOCITY_DAILY_COUNT_EXCEEDED"
    /**
     * Post No Debit: an administrative restriction on paying OUT, with no expiry.
     *
     * Distinct from TRANSFERS_RESTRICTED even though both are indefinite and both stop
     * outbound money. TRANSFERS_RESTRICTED is a security lock the customer caused and can
     * usually clear; PND is a compliance restriction the customer cannot lift and must not
     * be told how to work around. Collapsing them would put "contact support to reset your
     * PIN" in front of somebody under investigation.
     */
    | "ACCOUNT_PND";
  message: string;
  limit: number;
  remaining?: number;
  /** When the restriction lifts, for the codes that expire. */
  retryAt?: Date;
}

export interface SpendContext {
  tier: KycTier;
  /**
   * The internal tier, when the caller has read it. Takes precedence over `tier`.
   *
   * Part of the pure context for the same reason `premiumVip` and `configured` are: the pre-flight
   * middleware and the binding in-transaction check must not be able to disagree about which tier
   * applies. Supplying it from only one of them is the failure that matters — the middleware would
   * allow a transfer the lock then refuses, or worse, allow one it should not.
   */
  effectiveTier?: string | null;
  /** Absent or INDIVIDUAL means tier limits apply. */
  accountType?: string | null;
  /**
   * An approved Premium VIP grant, if this customer has one.
   *
   * Part of the pure context rather than resolved inside `evaluateSpend`, so that the
   * pre-flight middleware and the binding in-transaction check cannot disagree about
   * whether the grant applies — the same reason `configured` is passed in rather than
   * fetched here. Supplying it from only one of the two callers is the failure that
   * matters: the middleware would allow a ₦5m transfer and `assertSpendWithinLimits`
   * would then reject it under the lock, so the customer is told they are approved and
   * every payment still fails.
   */
  premiumVip?: PremiumVipGrant | null;
  amount: number;
  /** Total already spent in the rolling 24h window. */
  spent: number;
  /** users.reactivationLimitUntil, if set. */
  reactivationLimitUntil?: Date | null;
  /**
   * users.accountLockedUntil — the money-out restriction set by four wrong PINs.
   *
   * Surfaced to callers as `transfersRestrictedUntil`, which is what it means: it
   * has never blocked sign-in, only debits. See the note on
   * `SpendRejection.TRANSFERS_RESTRICTED`.
   */
  transfersRestrictedUntil?: Date | null;
  /** Set by an administrator; has no expiry. */
  isManuallyLocked?: boolean | null;
  /** users.transferHoldUntil / transferHoldReason — the credential-change cool-off. */
  transferHoldUntil?: Date | null;
  transferHoldReason?: string | null;
  /**
   * users.pndRestrictedAt — Post No Debit. Non-null means outbound money is stopped.
   *
   * Checked HERE, in the pure decision, rather than in a middleware of its own. A
   * middleware runs only in pre-flight and can be outrun by a request that was already
   * past it when the restriction was applied — which is exactly the weakness
   * `isSuspended` and `riskRating` still have. This is the only check that is re-read
   * under the advisory lock inside the debit transaction, so a PND applied while a
   * transfer is in flight still stops it.
   */
  pndRestrictedAt?: Date | null;
  /** Payments made in the last hour, and their total. Omit to skip velocity checks. */
  hourly?: { count: number; amount: number };
  /** Payments made in the rolling 24h window. Omit to skip the daily count cap. */
  dailyCount?: number;
  /**
   * Operator-configured limits from `effectiveTierLimits`.
   *
   * Passed in rather than read here so this function stays pure — which is what lets
   * the identical decision run in the pre-flight middleware and again inside the
   * debit transaction with no possibility of the two disagreeing. Omitting it uses
   * the compiled defaults.
   */
  configured?: Readonly<Record<KycTier, TierLimits>>;
  now?: Date;
}

// ── Velocity ─────────────────────────────────────────────────────────────────

/**
 * Frequency and short-window volume caps, per tier.
 *
 * The tier ceilings above answer "how much" over a day. They say nothing about
 * "how fast", and the two are different controls: a Tier 3 customer draining
 * ₦2,000,000 in forty transfers over four minutes is within every existing limit
 * and is the signature of a compromised session, not a customer paying bills.
 *
 * Deliberately generous relative to real behaviour. The purpose is to bound the
 * damage from an automated drain, not to police a busy afternoon — a cap a real
 * customer meets is a cap that generates support tickets and pressure to raise it.
 */
export interface VelocityLimits {
  /** Payments allowed in any rolling hour. */
  hourlyCount: number;
  /** Naira allowed out in any rolling hour. */
  hourlyAmount: number;
  /** Payments allowed in any rolling 24 hours. */
  dailyCount: number;
}

export const TIER_VELOCITY: Record<KycTier, VelocityLimits> = {
  // Tier 0 can move ₦3,000 a day in total, so the count is what matters here.
  0: { hourlyCount: 5, hourlyAmount: 3_000, dailyCount: 10 },
  1: { hourlyCount: 10, hourlyAmount: 50_000, dailyCount: 30 },
  2: { hourlyCount: 15, hourlyAmount: 100_000, dailyCount: 50 },
  3: { hourlyCount: 25, hourlyAmount: 1_000_000, dailyCount: 100 },
};

/**
 * Business velocity.
 *
 * A verified business has no AMOUNT ceiling — that is the point of the account
 * type — but it does get frequency caps, because "unlimited" was always about
 * transaction size, and an unbounded rate is a compromised integration draining a
 * corporate wallet. Set well above any plausible manual use.
 */
export const BUSINESS_VELOCITY: VelocityLimits = {
  hourlyCount: 200,
  hourlyAmount: UNLIMITED,
  dailyCount: 1_000,
};

/**
 * Velocity for a Premium VIP grant.
 *
 * ## Why the grant has to move this too
 *
 * Raising only the tier ceiling produced a customer who was approved for ₦5,000,000 a day and
 * could not move it. `TIER_VELOCITY[3].hourlyAmount` is ₦1,000,000, so a single ₦3,000,000
 * transfer was refused with `VELOCITY_HOURLY_AMOUNT_EXCEEDED` — the daily limit said yes and the
 * hourly rate said no. The customer would have been told their upgrade was live, seen the new
 * figure in the app, and had every large payment declined for a reason that mentioned a limit
 * they were never shown.
 *
 * So the hourly AMOUNT rises with the grant, to the daily ceiling: a VIP may move their whole
 * day's allowance in one hour, which is the point of granting it.
 *
 * ## What deliberately does NOT rise
 *
 * The COUNTS. `hourlyCount` and `dailyCount` bound an automated drain, and that risk has nothing
 * to do with how much a customer is trusted to move — a compromised session emptying a VIP wallet
 * in forty rapid transfers is exactly the case these exist for, and a high ceiling makes it worse
 * rather than better. Tier 3's counts are already generous relative to manual use.
 */
export function premiumVipVelocity(base: VelocityLimits, grant: PremiumVipGrant | null | undefined): VelocityLimits {
  if (!grant) return base;
  const daily = Number(grant.dailyNgn);
  if (!Number.isFinite(daily) || daily <= base.hourlyAmount) return base;
  return {
    ...base,
    hourlyAmount: Math.min(daily, REGULATORY_TIER_CEILINGS[3].daily),
  };
}

export function velocityFor(input: {
  tier: number | null | undefined;
  /**
   * The internal tier, when the caller has read it. Takes precedence over `tier`, exactly as in
   * `limitsFor` — velocity has to resolve the tier through the SAME function the ceilings do.
   *
   * Resolving it any other way is not a stylistic point. The ceiling and the rate are two halves of
   * one answer, and when they disagree the customer is told a number they cannot spend.
   */
  effectiveTier?: string | null;
  accountType?: string | null;
  premiumVip?: PremiumVipGrant | null;
}): VelocityLimits {
  if (normalizeAccountType(input.accountType) === "BUSINESS") return BUSINESS_VELOCITY;

  const code = effectiveTierOf({ kycTier: input.tier, effectiveTier: input.effectiveTier });

  /*
   * ── PREMIUM'S RATE RISES WITH ITS CEILING ────────────────────────────────────
   *
   * Promoting Premium from a grant to a tier reintroduced, through this function, the precise defect
   * `premiumVipVelocity` was written to remove. `limitsFor` learned to read `effective_tier`; this did
   * not. A customer on Tier 3 Premium therefore got a ₦5,000,000 daily ceiling and kept the hourly
   * rate of whatever their PROVIDER tier was — ₦1,000,000 at provider Tier 3, and ₦100,000 at provider
   * Tier 2, which is the common case because Premium is granted without the provider tier moving. They
   * would have been shown ₦5,000,000, and declined on a ₦200,000 transfer citing an hourly limit no
   * screen mentions.
   *
   * Caught by the tier-transition test asserting Premium may move ₦2,500,000, not by review.
   *
   * Reusing `premiumVipVelocity` rather than writing the arithmetic again keeps ONE place that decides
   * "the hourly amount rises to the day's allowance", so the tier and the legacy grant cannot drift
   * apart on the rate the way they had already drifted apart on the ceiling. The COUNTS deliberately
   * stay at Tier 3's for the reason given above: they bound an automated drain, and a customer trusted
   * with more money is not thereby trusted with more transactions.
   */
  if (code === "TIER_3_PREMIUM") {
    return premiumVipVelocity(TIER_VELOCITY[3], {
      dailyNgn: tierLimitsFor("TIER_3_PREMIUM").daily,
    });
  }

  const tier = tierLevelOf(code);
  // Tier 3 only, mirroring `applyPremiumVip` — a grant must not survive a demotion here either.
  if (tier === 3 && input.premiumVip) {
    return premiumVipVelocity(TIER_VELOCITY[3], input.premiumVip);
  }
  return TIER_VELOCITY[tier];
}

/** Start of the rolling one-hour velocity window. */
export function rolling1hStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - 60 * 60 * 1000);
}

/** Count and total of a wallet's payments in a window, using the same scope as spend. */
export async function measureVelocity(
  exec: Executor,
  walletId: number,
  since: Date,
): Promise<{ count: number; amount: number }> {
  const [row] = await exec
    .select({
      count: sql<string>`count(*)`,
      total: sql<string>`coalesce(sum(${transactions.amount}), '0')`,
    })
    .from(transactions)
    .where(dailySpendScope(walletId, since));
  const count = Number.parseInt(row?.count ?? "0", 10);
  const amount = Number.parseFloat(row?.total ?? "0");
  return {
    count: Number.isFinite(count) ? count : 0,
    amount: Number.isFinite(amount) ? amount : 0,
  };
}

/**
 * Pure limit decision. No I/O, so the same logic can run in the pre-flight
 * middleware AND again inside the debit transaction without any risk of the
 * two disagreeing.
 *
 * Returns `null` when the spend is allowed.
 */
export function evaluateSpend(ctx: SpendContext): SpendRejection | null {
  const now = ctx.now ?? new Date();
  const limits = limitsFor({
    tier: ctx.tier,
    effectiveTier: ctx.effectiveTier,
    accountType: ctx.accountType,
    configured: ctx.configured,
    premiumVip: ctx.premiumVip,
  });
  const isBusiness = normalizeAccountType(ctx.accountType) === "BUSINESS";

  /*
   * Restrictions are evaluated BEFORE the amount ceilings, and in this order,
   * because they are categorical rather than quantitative: while one is in force
   * the answer is no regardless of the amount, and telling a restricted customer
   * their daily limit would be answering a question they did not ask.
   *
   * All four live here rather than in their own middleware for one reason: this
   * function is the only limit logic that runs BOTH in pre-flight middleware and
   * again inside the debit transaction. A restriction checked anywhere else can be
   * outrun by a request that was already past the check when it was applied, and
   * can be forgotten by the next money route somebody adds.
   */

  /*
   * ── 0. Post No Debit ───────────────────────────────────────────────────────
   *
   * First, ahead of every other restriction, because it is the only one imposed by an
   * investigation rather than by the customer's own behaviour. If a PND'd account also
   * has a PIN lock, the honest answer is the PND: telling them to wait 24 hours for a
   * PIN lock to expire would be a promise that their payment will then go through, and
   * it will not.
   *
   * `limit: 0` and no `retryAt`. PND has no expiry — it ends when a human lifts it — and
   * inventing a retry time would have the customer come back to the same refusal.
   */
  if (ctx.pndRestrictedAt) {
    return {
      code: "ACCOUNT_PND",
      limit: 0,
      message: PND_CUSTOMER_MESSAGE,
    };
  }

  // ── 1. PIN restriction (four wrong PINs → 24 hours) ─────────────────────────
  if (ctx.isManuallyLocked) {
    return {
      code: "TRANSFERS_RESTRICTED",
      limit: 0,
      message: "Outgoing transactions are restricted on this account. Please contact support.",
    };
  }
  if (ctx.transfersRestrictedUntil && ctx.transfersRestrictedUntil > now) {
    const hours = Math.max(1, Math.ceil((ctx.transfersRestrictedUntil.getTime() - now.getTime()) / 3_600_000));
    return {
      code: "TRANSFERS_RESTRICTED",
      limit: 0,
      retryAt: ctx.transfersRestrictedUntil,
      message:
        `For your security, money-out transactions are paused for ${hours} more hour${hours === 1 ? "" : "s"} ` +
        `after too many incorrect PIN attempts. You can still sign in, check your balance and view your history.`,
    };
  }

  // ── 2. Cool-off hold after a sensitive credential change ────────────────────
  const hold = evaluateTransferHold(
    { transferHoldUntil: ctx.transferHoldUntil ?? null, transferHoldReason: ctx.transferHoldReason ?? null },
    now,
  );
  if (hold.held) {
    return {
      code: "TRANSFER_HOLD_ACTIVE",
      limit: 0,
      retryAt: hold.until ?? undefined,
      message: hold.message!,
    };
  }

  // ── 3. Velocity ─────────────────────────────────────────────────────────────
  const velocity = velocityFor({
    tier: ctx.tier,
    // The same resolution the ceilings above used. Omitting it here is what made a Premium tier
    // unspendable: limit ₦5,000,000, rate ₦100,000/hour.
    effectiveTier: ctx.effectiveTier,
    accountType: ctx.accountType,
    // Without this a granted VIP passes the daily ceiling and is then refused by the hourly rate.
    premiumVip: ctx.premiumVip,
  });
  if (ctx.hourly) {
    if (ctx.hourly.count >= velocity.hourlyCount) {
      return {
        code: "VELOCITY_HOURLY_COUNT_EXCEEDED",
        limit: velocity.hourlyCount,
        remaining: 0,
        message:
          `You have made ${ctx.hourly.count} payments in the last hour, which is the most we allow. ` +
          `Please try again a little later.`,
      };
    }
    if (
      Number.isFinite(velocity.hourlyAmount) &&
      ctx.hourly.amount + ctx.amount > velocity.hourlyAmount
    ) {
      const remaining = Math.max(0, velocity.hourlyAmount - ctx.hourly.amount);
      return {
        code: "VELOCITY_HOURLY_AMOUNT_EXCEEDED",
        limit: velocity.hourlyAmount,
        remaining,
        message:
          `You can move up to ${formatLimit(velocity.hourlyAmount)} per hour. ` +
          `You have ${formatLimit(remaining)} left in this hour.`,
      };
    }
  }
  if (ctx.dailyCount !== undefined && ctx.dailyCount >= velocity.dailyCount) {
    return {
      code: "VELOCITY_DAILY_COUNT_EXCEEDED",
      limit: velocity.dailyCount,
      remaining: 0,
      message:
        `You have reached the maximum of ${velocity.dailyCount} payments in 24 hours. ` +
        `Please try again tomorrow.`,
    };
  }

  const inReactivationWindow =
    !!ctx.reactivationLimitUntil && ctx.reactivationLimitUntil > now;

  // The CBN device-change ceiling overrides the tier only where it is stricter.
  const perTransaction = inReactivationWindow
    ? Math.min(limits.perTransaction, CBN_REACTIVATION_DAILY_LIMIT)
    : limits.perTransaction;
  const daily = inReactivationWindow
    ? Math.min(limits.daily, CBN_REACTIVATION_DAILY_LIMIT)
    : limits.daily;

  if (ctx.amount > perTransaction) {
    if (inReactivationWindow && perTransaction === CBN_REACTIVATION_DAILY_LIMIT) {
      return {
        code: "CBN_REACTIVATION_LIMIT",
        limit: perTransaction,
        message:
          `A ${formatLimit(CBN_REACTIVATION_DAILY_LIMIT)} per-transaction limit applies to your ` +
          `account for 24 hours after switching devices, as required by CBN regulations.`,
      };
    }
    return {
      code: "KYC_PER_TRANSACTION_LIMIT_EXCEEDED",
      limit: perTransaction,
      message:
        `The most you can send in a single transaction is ${formatLimit(perTransaction)}. ` +
        // A business account has no tier to upgrade to, so pointing one at KYC
        // would send it somewhere that cannot help.
        (isBusiness
          ? `Please split this into smaller transactions.`
          : ctx.tier < 3
            ? `Complete Tier ${ctx.tier + 1} verification to raise this limit.`
            : `Please split this into smaller transactions.`),
    };
  }

  if (ctx.spent + ctx.amount > daily) {
    const remaining = Math.max(0, daily - ctx.spent);
    return {
      code: inReactivationWindow && daily === CBN_REACTIVATION_DAILY_LIMIT
        ? "CBN_REACTIVATION_LIMIT"
        : "KYC_DAILY_LIMIT_EXCEEDED",
      limit: daily,
      remaining,
      message:
        `Daily transaction limit of ${formatLimit(daily)} reached. ` +
        `You have ${formatLimit(remaining)} remaining today.` +
        (!inReactivationWindow && !isBusiness && ctx.tier < 3
          ? ` Complete Tier ${ctx.tier + 1} verification to increase your limits.`
          : ""),
    };
  }

  return null;
}

// ── Race-safe enforcement ───────────────────────────────────────────────────

/**
 * Thrown by `assertSpendWithinLimits` when a debit would breach a limit.
 * Carries the HTTP-shaped rejection so route handlers can surface it verbatim.
 */
export class LimitExceededError extends Error {
  readonly rejection: SpendRejection;
  constructor(rejection: SpendRejection) {
    super(rejection.message);
    this.name = "LimitExceededError";
    this.rejection = rejection;
  }
}

/**
 * Serialize all spend decisions for one user for the remainder of the
 * transaction.
 *
 * Every limit check in this codebase used to be a pre-flight read in
 * middleware, committed long before the debit ran. N concurrent requests each
 * read the same "spent so far" value, each concluded there was room, and all N
 * went through — a Tier 1 user could move arbitrarily more than ₦50,000 by
 * firing parallel requests. Holding a per-user advisory lock for the duration
 * of the debit transaction makes the check-then-debit sequence atomic.
 *
 * Namespaced with a `spend:` prefix so it cannot collide with the identity
 * session lock, which keys on the bare userId.
 */
export async function lockUserSpend(tx: any, userId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`spend:${userId}`}))`);
}

/**
 * Authoritative limit check. MUST be called inside the same transaction that
 * performs the debit, after `lockUserSpend`.
 *
 * Throws `LimitExceededError` if the debit is not permitted. Any other failure
 * propagates and rolls the transaction back — the check fails CLOSED, because a
 * limit that cannot be verified must never let money move.
 */
export async function assertSpendWithinLimits(
  tx: any,
  opts: { userId: string; walletId: number; amount: number; now?: Date },
): Promise<void> {
  await lockUserSpend(tx, opts.userId);

  const [userRow] = await tx
    .select({
      kycTier: users.kycTier,
      /*
       * The internal tier, read HERE, inside the transaction that moves the money and under the
       * advisory lock — which is the whole of what "immediately before execution" means.
       *
       * An admin downgrade takes effect on the very next payment with no cache to invalidate and no
       * session to refresh, exactly as every restriction above does. Reading it in the middleware
       * alone would let a request already past pre-flight settle against the tier the customer used to
       * have.
       */
      effectiveTier: users.effectiveTier,
      accountType: users.accountType,
      reactivationLimitUntil: users.reactivationLimitUntil,
      // Every restriction is re-read HERE, inside the transaction that moves the
      // money. A hold or a PIN restriction applied while a payment was in flight
      // must still stop it, and only a read under the advisory lock can guarantee
      // that.
      accountLockedUntil: users.accountLockedUntil,
      isManuallyLocked: users.isManuallyLocked,
      transferHoldUntil: users.transferHoldUntil,
      transferHoldReason: users.transferHoldReason,
      // Post No Debit, re-read inside the transaction like every other restriction, so a
      // PND applied while a payment is in flight still stops it.
      pndRestrictedAt: users.pndRestrictedAt,
      /*
       * The Premium VIP grant, read HERE as well as in the middleware.
       *
       * This is the half that actually matters. `enforceKycLimits` is documented as a
       * non-binding pre-flight; THIS is the check that decides. Selecting the grant in
       * the middleware alone would let a VIP see their ₦5m ceiling, pass pre-flight, and
       * then be rejected under the advisory lock by a check still reading the ₦2m tier
       * default — so an approved customer would be told the upgrade worked and find that
       * every large payment fails.
       *
       * Re-reading it in the transaction also means a REVOKED grant binds on the very
       * next payment, the same property every restriction above relies on.
       */
      premiumVipDailyNgn: users.premiumVipDailyNgn,
      premiumVipPerTxnNgn: users.premiumVipPerTxnNgn,
      premiumVipBalanceUncapped: users.premiumVipBalanceUncapped,
    })
    .from(users)
    .where(eq(users.id, opts.userId));

  const spent = await sumDailySpend(tx, opts.walletId, opts.now);
  const hourly = await measureVelocity(tx, opts.walletId, rolling1hStart(opts.now));
  const daily = await measureVelocity(tx, opts.walletId, rolling24hStart(opts.now));
  /*
   * Read inside the transaction, like the tier and the account type.
   *
   * A limit lowered by compliance mid-incident must bind on the very next payment.
   * Reading it in the middleware only would let a request that was already past
   * pre-flight settle against the old, wider limit — which is the same class of race
   * the in-transaction check exists to close.
   */
  const configured = await effectiveTierLimits(tx, { inTransaction: true });

  const rejection = evaluateSpend({
    tier: normalizeTier(userRow?.kycTier),
    effectiveTier: userRow?.effectiveTier ?? null,
    // Read inside the transaction, like the tier: a business downgrade must take
    // effect on the very next payment, not whenever a cache happens to expire.
    accountType: userRow?.accountType ?? null,
    amount: opts.amount,
    spent,
    reactivationLimitUntil: userRow?.reactivationLimitUntil ?? null,
    transfersRestrictedUntil: userRow?.accountLockedUntil ?? null,
    isManuallyLocked: userRow?.isManuallyLocked ?? null,
    transferHoldUntil: userRow?.transferHoldUntil ?? null,
    transferHoldReason: userRow?.transferHoldReason ?? null,
    pndRestrictedAt: userRow?.pndRestrictedAt ?? null,
    // The grant read above, applied by the same pure function the middleware uses.
    premiumVip: userRow ? premiumVipGrantFrom(userRow) : null,
    hourly,
    dailyCount: daily.count,
    configured,
    now: opts.now,
  });

  if (rejection) throw new LimitExceededError(rejection);
}

/**
 * Resolve the balance cap that applies to a wallet's owner, for passing to
 * `creditWallet({ capLimit })`. Returns `undefined` when uncapped.
 */
export async function balanceCapForWallet(
  exec: Executor,
  walletId: number,
): Promise<number | undefined> {
  const [row] = await exec
    .select({
      kycTier: users.kycTier,
      /*
       * The internal tier, so the credit-side ceiling follows the same tier as the debit side.
       *
       * Receiving money continues to work according to the customer's current status — and "current"
       * has to mean the same thing on both sides of the wallet, or a Tier 3 Premium customer would be
       * uncapped on what they may send and capped on what they may receive.
       */
      effectiveTier: users.effectiveTier,
      accountType: users.accountType,
      // The legacy grant, still read for accounts the migration has not promoted. See the note in
      // `limitsFor` on why this stays until every path reads the tier.
      premiumVipDailyNgn: users.premiumVipDailyNgn,
      premiumVipPerTxnNgn: users.premiumVipPerTxnNgn,
      premiumVipBalanceUncapped: users.premiumVipBalanceUncapped,
    })
    .from(wallets)
    .innerJoin(users, eq(users.id, wallets.userId))
    .where(eq(wallets.id, walletId));
  return balanceCapFor(
    row?.kycTier,
    row?.accountType,
    row ? premiumVipGrantFrom(row) : null,
    row?.effectiveTier ?? null,
  );
}
