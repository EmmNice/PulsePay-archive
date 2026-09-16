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
  ACCOUNT_UPGRADE_LABEL,
  BUSINESS_LIMITS,
  MIN_TIER_FOR_UPGRADE,
  PREMIUM_VIP_GRANT,
  PREMIUM_VIP_LABEL,
  effectiveLimitsPayload,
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

  /*
   * Slice a top-level export's body by STRUCTURE, never by a byte budget.
   *
   * Every fixed-count version of this in the file has already rotted once. `assertSpendWithinLimits`
   * used `at + 3500` against a line at offset 3494 and survived on six characters. `balanceCapForWallet`
   * used `at + 1200` and broke the day the tier-system SELECT grew one column, pushing
   * `premiumVipGrantFrom(row)` to offset 1204 — a red test reporting that the grant was no longer
   * resolved when it was resolved four bytes out of frame. A false failure here is not harmless: it
   * trains whoever sees it to treat this file's alarms as noise, and these alarms guard the one
   * defect no unit test can see (pre-flight and the binding check disagreeing about the grant).
   *
   * `undefined` on no-match is deliberate — `balanceCapForWallet` is the last export in limits.ts,
   * and slicing to a not-found -1 would silently yield the empty string, passing nothing and
   * failing everything.
   */
  const exportBody = (src: string, marker: string): string => {
    const at = src.indexOf(marker);
    expect(at, `${marker} not found — renamed or removed`).toBeGreaterThan(-1);
    const end = src.indexOf("\nexport ", at + 1);
    return src.slice(at, end > at ? end : undefined);
  };

  it("the binding in-transaction check selects and applies the grant", () => {
    const body = exportBody(read("limits.ts"), "export async function assertSpendWithinLimits");
    expect(body).toContain("premiumVipDailyNgn: users.premiumVipDailyNgn");
    expect(body).toContain("premiumVipBalanceUncapped: users.premiumVipBalanceUncapped");
    expect(body).toContain("premiumVip: userRow ? premiumVipGrantFrom(userRow) : null");
  });

  it("the pre-flight middleware selects and applies the same grant", () => {
    const body = exportBody(read("kyc.ts"), "export const enforceKycLimits");
    expect(body).toContain("premiumVipDailyNgn: users.premiumVipDailyNgn");
    expect(body).toContain("premiumVip: userRow ? premiumVipGrantFrom(userRow) : null");
  });

  it("the credit path resolves the grant too, so an uncapped balance is real", () => {
    const body = exportBody(read("limits.ts"), "export async function balanceCapForWallet");
    expect(body).toContain("premiumVipBalanceUncapped: users.premiumVipBalanceUncapped");
    expect(body).toContain("premiumVipGrantFrom(row)");
  });

  it("both enforcement points also read the effective tier, or a downgrade is cosmetic", () => {
    /*
     * The tier-system counterpart of the grant-parity trap above. The admin-set effective tier is
     * the column that makes "Tier 3 -> Tier 2 takes effect now" true. If only the pre-flight reads
     * it, a downgraded customer is told they are Tier 2 and still spends at Tier 3 under the lock,
     * which is the failure that actually costs money. If only the binding check reads it, they are
     * refused at the door with no explanation. Both must select it.
     */
    const limits = read("limits.ts");
    expect(exportBody(limits, "export async function assertSpendWithinLimits")).toContain(
      "effectiveTier: users.effectiveTier",
    );
    expect(exportBody(limits, "export async function balanceCapForWallet")).toContain(
      "effectiveTier: users.effectiveTier",
    );
    expect(exportBody(read("kyc.ts"), "export const enforceKycLimits")).toContain(
      "effectiveTier: users.effectiveTier",
    );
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


/**
 * The limit-upgrade screen must not promise a ceiling the money path will refuse.
 *
 * ## What was reported
 *
 * A customer reconciled from Tier 3 down to Tier 2 — to match what 9PSB actually holds — opened
 * Services → Request limit upgrade and read:
 *
 *     Your account is Ultimate
 *     Your daily transfer limit is ₦5,000,000.00 and there is no maximum balance on your wallet.
 *
 * Their enforced limit was Tier 2. `applyPremiumVip` had done exactly what it says it does — refused
 * the grant because the account is no longer Tier 3, so that "a demotion is effective immediately" —
 * while `GET /api/limit-upgrade/eligibility` answered `granted: !!premium_vip_granted_at` and reported
 * the STORED grant column as the customer's limit. Two answers to one question, and the customer was
 * shown the wrong one.
 *
 * The direction is what makes it serious. A screen understating a limit is an annoyance; a screen
 * OVERstating it means the customer finds out by being blocked partway through a payment they had
 * every reason to believe would go through.
 *
 * ## What is asserted
 *
 * That the endpoint asks the money path's own question rather than keeping a second rule. The grant
 * arithmetic itself is covered above; these are about the two never disagreeing again.
 */
describe("the limit-upgrade screen agrees with the money path", () => {
  /*
   * Comments stripped, the same way `bill-purchase-truthful-status.test.ts` does it. The docblock at
   * the fix QUOTES the expression that shipped the bug — which is the point of it — so a negative
   * assertion against the raw file matches the explanation of the defect rather than the defect.
   * Caught by this test failing on its own comment.
   */
  const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^[ \t]*\/\/.*$/gm, " ");

  /** The reported customer exactly: a full grant on a Tier 2 account. */
  const demotedWithGrant = {
    kycTier: 2,
    accountType: "INDIVIDUAL",
    premiumVipDailyNgn: "5000000.00",
    premiumVipPerTxnNgn: "5000000.00",
    premiumVipBalanceUncapped: true,
  };

  it("does not call a demoted customer Ultimate", () => {
    const effective = effectiveLimitsPayload(demotedWithGrant);
    expect(effective.label).not.toBe(ACCOUNT_UPGRADE_LABEL);
    expect(effective.daily).toBe(TIER_LIMITS[2].daily);
    // And the uncapped balance goes with it — that was the other half of the sentence on screen.
    expect(effective.balanceCap).not.toBeNull();
  });

  it("still calls the same customer Ultimate once they are Tier 3 again", () => {
    /*
     * The grant is dormant, not destroyed. Nothing is rewritten on demotion — the gate is on read —
     * so restoring the tier restores the entitlement with no second write, which is the property the
     * read-time gate exists to give.
     */
    const effective = effectiveLimitsPayload({ ...demotedWithGrant, kycTier: 3 });
    expect(effective.label).toBe(ACCOUNT_UPGRADE_LABEL);
    expect(effective.daily).toBe(5_000_000);
    expect(effective.balanceCap).toBeNull();
  });

  it("derives `granted` from the effective label, not from the stored stamp", () => {
    /*
     * A source assertion, because the derivation is inline in the route handler. The exact expression
     * that shipped the wrong figure is named so it cannot come back unnoticed.
     */
    expect(routes).toMatch(
      /grantInEffect\s*=\s*grantStamped\s*&&\s*effective\.label\s*===\s*ACCOUNT_UPGRADE_LABEL/,
    );
    expect(routes).not.toMatch(/granted:\s*!!user\.premiumVipGrantedAt/);
  });

  it("reports the EFFECTIVE daily limit, never the stored grant column", () => {
    // `grantedDailyNgn` is the number printed on the screen, so it has to be the enforced one.
    expect(routes).toMatch(/grantedDailyNgn:\s*grantInEffect\s*\?\s*effective\.daily\s*:\s*null/);
    expect(routes).not.toMatch(
      /grantedDailyNgn:\s*user\.premiumVipDailyNgn\s*\?\s*Number\(user\.premiumVipDailyNgn\)/,
    );
  });

  it("tells a dormant-grant customer that it is paused, not that they must apply", () => {
    /*
     * "You must complete Tier 3 verification before requesting a high-volume limit upgrade" is true
     * and reads as though they never had the upgrade. Theirs is approved and waiting, and being told
     * to apply for something already held is its own kind of wrong answer.
     */
    expect(routes).toContain("grantDormant");
    expect(routes).toMatch(/limits are paused because this account is currently Tier/);
    expect(routes).toMatch(/resume automatically once Tier 3 verification is complete/);
  });

  it("does not offer the application form to somebody whose grant is already in effect", () => {
    // `eligible` gained the `!grantInEffect` term; without it a granted customer is shown a form
    // that `submitLimitUpgradeRequest` would refuse with ALREADY_GRANTED.
    expect(routes).toMatch(/eligible:\s*tier\s*>=\s*MIN_TIER_FOR_UPGRADE\s*&&\s*!grantInEffect/);
  });
});
