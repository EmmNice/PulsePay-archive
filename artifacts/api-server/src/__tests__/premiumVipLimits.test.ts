/**
 * Premium VIP — the per-user limit override.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## What this feature had to work around
 *
 * Every limit in this system is per-TIER, not per-user. `TIER_LIMITS` is a compiled table keyed
 * by `kyc_tier`, and the operator overrides are global `card_settings` rows. So the natural
 * reading of the brief — "set `max_daily_transfer_ngn = 5,000,000`" — is wrong twice:
 *
 *   1. `bank_controls` is a flat GLOBAL key/value table with no `user_id`. Writing it raises the
 *      ceiling for every customer at once.
 *   2. Nothing on the money path reads those keys. They appear only in `controls.ts` and the two
 *      admin routes that display and edit them — so it would ALSO have had no effect, which is
 *      the worse half: the admin sees the number change and believes the upgrade is live.
 *
 * These tests are therefore mostly about the boundaries of a genuinely new per-user override:
 * that it only ever raises, only at Tier 3, never past the licence, and that it is applied in
 * BOTH places a limit is checked.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * `limits.ts` imports `db` at module scope, so a connection string has to exist before it loads
 * even though every function used here is pure. Set first, then imported DYNAMICALLY — a static
 * import is hoisted above this assignment and would still fail. Same pattern as
 * `tier-limit-config.test.ts`.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  BUSINESS_LIMITS,
  MIN_TIER_FOR_UPGRADE,
  PREMIUM_VIP_GRANT,
  PREMIUM_VIP_LABEL,
  REGULATORY_TIER_CEILINGS,
  TIER_LIMITS,
  TIER_VELOCITY,
  applyPremiumVip,
  balanceCapFor,
  evaluateSpend,
  limitsFor,
  premiumVipGrantFrom,
  premiumVipVelocity,
} = await import("../limits");

const GRANT = { dailyNgn: 5_000_000, perTxnNgn: 5_000_000, balanceUncapped: true };

describe("what a grant changes", () => {
  it("raises a Tier 3 customer to the licensed ceiling", () => {
    const limits = limitsFor({ tier: 3, premiumVip: GRANT });
    expect(limits.daily).toBe(5_000_000);
    expect(limits.perTransaction).toBe(5_000_000);
    expect(limits.label).toBe(PREMIUM_VIP_LABEL);
  });

  it("removes the balance ceiling", () => {
    /*
     * `undefined` is how every credit path spells "no cap" — `creditWallet({capLimit})` skips the
     * check when it is absent. So an uncapped grant reaches the same state a BUSINESS account
     * does, and no credit path needed changing.
     */
    expect(balanceCapFor(3, "INDIVIDUAL", GRANT)).toBeUndefined();
    expect(balanceCapFor(3, "INDIVIDUAL", null)).toBe(TIER_LIMITS[3].balanceCap);
  });

  it("is labelled as an entitlement, not as a tier", () => {
    /*
     * Tier 2 is already "Premium Wallet" and Tier 3 "Ultimate Wallet". A grant that reused either
     * name would appear in a limit error as though the customer's tier had changed.
     */
    expect(PREMIUM_VIP_LABEL).not.toBe(TIER_LIMITS[2].label);
    expect(PREMIUM_VIP_LABEL).not.toBe(TIER_LIMITS[3].label);
  });
});

describe("the three rules that stop this being abusable", () => {
  it("does nothing below Tier 3, even with a grant stored", () => {
    /*
     * The grant is issued off Tier 3 identity and address verification, so it must not survive a
     * demotion. Gating on the tier at READ time means compliance demoting an account takes the
     * ceiling with it immediately, with no second write to remember.
     */
    for (const tier of [0, 1, 2] as const) {
      expect(limitsFor({ tier, premiumVip: GRANT })).toEqual(TIER_LIMITS[tier]);
    }
  });

  it("clamps to the regulatory ceiling, whatever the column says", () => {
    /*
     * A stored grant is data — a bad admin input, a bad migration or a corrupted row could
     * otherwise put an unlicensed ceiling on the money path. Clamping on read makes the licence
     * the binding constraint regardless of what is in the database.
     */
    const absurd = limitsFor({ tier: 3, premiumVip: { dailyNgn: 999_000_000, perTxnNgn: 999_000_000 } });
    expect(absurd.daily).toBe(REGULATORY_TIER_CEILINGS[3].daily);
    expect(absurd.perTransaction).toBe(REGULATORY_TIER_CEILINGS[3].perTransaction);
  });

  it("only ever RAISES — a grant cannot be used to restrict somebody", () => {
    /*
     * Restriction has its own machinery (PND, manual lock, holds) which is visible, auditable and
     * reversible. A limit that silently shrank through this path would be invisible to all of it.
     */
    const lowered = limitsFor({ tier: 3, premiumVip: { dailyNgn: 1_000, perTxnNgn: 1_000 } });
    expect(lowered.daily).toBe(TIER_LIMITS[3].daily);
    expect(lowered.perTransaction).toBe(TIER_LIMITS[3].perTransaction);
  });

  it("returns the shared table object when nothing changes, so the common path allocates nothing", () => {
    expect(applyPremiumVip(TIER_LIMITS[3], 3, null)).toBe(TIER_LIMITS[3]);
    expect(applyPremiumVip(TIER_LIMITS[3], 3, { dailyNgn: 0, perTxnNgn: null })).toBe(TIER_LIMITS[3]);
  });

  it("leaves a BUSINESS account alone — it is already unlimited", () => {
    expect(limitsFor({ tier: 3, accountType: "BUSINESS", premiumVip: GRANT })).toBe(BUSINESS_LIMITS);
  });
});

describe("reading the grant off a database row", () => {
  it("treats an ungranted row as no grant", () => {
    expect(
      premiumVipGrantFrom({
        premiumVipDailyNgn: null,
        premiumVipPerTxnNgn: null,
        premiumVipBalanceUncapped: false,
      }),
    ).toBeNull();
  });

  it("parses numeric columns, which pg returns as strings", () => {
    /*
     * `numeric(14,2)` comes back as "5000000.00". Comparing that against a number would coerce
     * per-operator and silently misbehave — the parse has to happen here, once.
     */
    const grant = premiumVipGrantFrom({
      premiumVipDailyNgn: "5000000.00",
      premiumVipPerTxnNgn: "5000000.00",
      premiumVipBalanceUncapped: true,
    });
    expect(grant).toEqual({ dailyNgn: 5_000_000, perTxnNgn: 5_000_000, balanceUncapped: true });
  });

  it("counts an uncapped balance alone as a grant", () => {
    // The three fields are independent; a row with only the waiver set is still a grant.
    expect(
      premiumVipGrantFrom({
        premiumVipDailyNgn: null,
        premiumVipPerTxnNgn: null,
        premiumVipBalanceUncapped: true,
      }),
    ).toEqual({ dailyNgn: null, perTxnNgn: null, balanceUncapped: true });
  });
});

describe("the decision that actually gates a payment", () => {
  /*
   * `hourly` is what has ALREADY moved this hour, and the velocity check adds `amount` to it.
   * An earlier version of this fixture set `hourly.amount` to the same ₦3,000,000 being sent,
   * so the check correctly saw ₦6,000,000 against a ₦5,000,000 hourly cap and refused — the
   * fixture was double-counting the payment under test, not the code being wrong.
   */
  const base = {
    amount: 3_000_000,
    spent: 0,
    hourly: { count: 1, amount: 0 },
    dailyCount: 1,
  };

  it("refuses ₦3m at Tier 3 without a grant", () => {
    // The Tier 3 default is ₦2,000,000, so this is the case the upgrade exists for.
    const rejection = evaluateSpend({ tier: 3, ...base });
    expect(rejection).not.toBeNull();
  });

  it("allows it with a grant", () => {
    expect(evaluateSpend({ tier: 3, premiumVip: GRANT, ...base })).toBeNull();
  });

  it("still refuses beyond the licensed ceiling", () => {
    /*
     * The grant is not a bypass. ₦6m is over the ₦5m licence even for a VIP, and must be refused
     * by the same code path rather than by a separate check somebody could forget.
     */
    const rejection = evaluateSpend({ tier: 3, premiumVip: GRANT, ...base, amount: 6_000_000 });
    expect(rejection).not.toBeNull();
  });

  it("a grant does not lift a restriction", () => {
    /*
     * The most important assertion here. Premium VIP raises a ceiling; it must not become a way
     * around Post No Debit, a manual lock or a transfer hold — those are refusals about WHETHER
     * money may move, not how much.
     */
    expect(
      evaluateSpend({ tier: 3, premiumVip: GRANT, ...base, pndRestrictedAt: new Date() }),
    ).not.toBeNull();
    expect(
      evaluateSpend({ tier: 3, premiumVip: GRANT, ...base, isManuallyLocked: true }),
    ).not.toBeNull();
  });
});

describe("what approval grants matches the licence", () => {
  it("grants exactly the Tier 3 regulatory ceiling, not an invented number", () => {
    /*
     * ₦5,000,000 is `REGULATORY_TIER_CEILINGS[3]`, so approval lifts a customer to the top of the
     * envelope PulsePay is licensed for — and the clamp in `applyPremiumVip` reads the same
     * constant, so the two cannot drift.
     */
    expect(PREMIUM_VIP_GRANT.dailyNgn).toBe(REGULATORY_TIER_CEILINGS[3].daily);
    expect(PREMIUM_VIP_GRANT.perTxnNgn).toBe(REGULATORY_TIER_CEILINGS[3].perTransaction);
    expect(PREMIUM_VIP_GRANT.balanceUncapped).toBe(true);
  });

  it("gates on Tier 3", () => {
    expect(MIN_TIER_FOR_UPGRADE).toBe(3);
  });
});

describe("the override is applied in BOTH places a limit is checked", () => {
  /*
   * Source assertions, and the single most valuable check in this file.
   *
   * `enforceKycLimits` is documented as a NON-BINDING pre-flight; `assertSpendWithinLimits` is
   * the check that decides, under an advisory lock inside the debit transaction. Supplying the
   * grant to only one of them produces the worst possible outcome: the customer is told the
   * upgrade is live, passes pre-flight, and every large payment is then refused under the lock by
   * a check still reading the ₦2m tier default.
   *
   * No unit test of either function can catch that, because each is individually correct.
   */
  const read = (p: string) => readFileSync(join(__dirname, "..", p), "utf8");

  it("the binding in-transaction check selects and applies the grant", () => {
    const src = read("limits.ts");
    const at = src.indexOf("export async function assertSpendWithinLimits");
    expect(at).toBeGreaterThan(-1);
    // Sliced to the next top-level export rather than a fixed byte count: the first version used
    // `at + 3500` and the line it needed sat at offset 3494, so the assertion passed on six
    // characters of luck and would have broken on any comment edit above it.
    const end = src.indexOf("\nexport ", at + 1);
    const body = src.slice(at, end > at ? end : undefined);
    expect(body).toContain("premiumVipDailyNgn: users.premiumVipDailyNgn");
    expect(body).toContain("premiumVipBalanceUncapped: users.premiumVipBalanceUncapped");
    expect(body).toContain("premiumVip: userRow ? premiumVipGrantFrom(userRow) : null");
  });

  it("the pre-flight middleware selects and applies the same grant", () => {
    const src = read("kyc.ts");
    const at = src.indexOf("export const enforceKycLimits");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 6000);
    expect(body).toContain("premiumVipDailyNgn: users.premiumVipDailyNgn");
    expect(body).toContain("premiumVip: userRow ? premiumVipGrantFrom(userRow) : null");
  });

  it("the credit path resolves the grant too, so an uncapped balance is real", () => {
    const src = read("limits.ts");
    const at = src.indexOf("export async function balanceCapForWallet");
    const body = src.slice(at, at + 1200);
    expect(body).toContain("premiumVipBalanceUncapped: users.premiumVipBalanceUncapped");
    expect(body).toContain("premiumVipGrantFrom(row)");
  });

  it("does NOT write the global bank_controls velocity keys", () => {
    /*
     * The trap this whole design avoids, pinned so nobody "simplifies" it back. Those keys are
     * global and unenforced; writing one would change every customer's stated ceiling and no
     * customer's actual one.
     *
     * Comments are STRIPPED before matching. The first version of this test failed against its own
     * subject, because `limitUpgrade.ts` names `max_daily_transfer_ngn` in the docblock explaining
     * why not to use it — an assertion satisfied by prose describing a thing rather than the thing.
     */
    const code = read("limitUpgrade.ts")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toContain("max_daily_transfer_ngn");
    expect(code).not.toContain("bankControls");
  });

  it("raises the hourly velocity with the grant, or the ceiling is unusable", () => {
    /*
     * The bug this caught. `TIER_VELOCITY[3].hourlyAmount` is ₦1,000,000, so a customer granted
     * ₦5,000,000 a day was refused a single ₦3,000,000 transfer with
     * VELOCITY_HOURLY_AMOUNT_EXCEEDED — approved, shown the new figure, and unable to use it.
     */
    const base = TIER_VELOCITY[3];
    const raised = premiumVipVelocity(base, GRANT);
    expect(raised.hourlyAmount).toBe(5_000_000);
    // The COUNTS must not move: they bound an automated drain, which a high ceiling worsens.
    expect(raised.hourlyCount).toBe(base.hourlyCount);
    expect(raised.dailyCount).toBe(base.dailyCount);
  });

  it("the velocity raise is also clamped to the licence and never lowers", () => {
    expect(premiumVipVelocity(TIER_VELOCITY[3], { dailyNgn: 99_000_000 }).hourlyAmount).toBe(
      REGULATORY_TIER_CEILINGS[3].daily,
    );
    expect(premiumVipVelocity(TIER_VELOCITY[3], { dailyNgn: 10 })).toBe(TIER_VELOCITY[3]);
    expect(premiumVipVelocity(TIER_VELOCITY[3], null)).toBe(TIER_VELOCITY[3]);
  });
});
