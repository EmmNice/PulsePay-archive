/**
 * One name per tier, across five files that had five different ideas.
 * ─────────────────────────────────────────────────────────────────────────────
 * The names asked for:
 *
 *     Tier 1 — Standard      Tier 2 — Pro      Tier 3 — Premium      upgrade — Ultimate
 *
 * "Pro" and "Premium" were swapped on 2026-09-11 at the product owner's request: Tier 2 had been
 * "Premium" and Tier 3 "Pro Tier", which read as a DEMOTION on the way up — a customer completing
 * NIN verification moved from Premium to Pro. The order now matches the limits: Basic → Standard →
 * Pro → Premium → Ultimate. The swap is the reason this test reads every copy rather than trusting
 * that a rename was applied everywhere.
 *
 * They were previously spelled three different ways depending on which screen the customer opened:
 *
 *     api-server limits.ts   Basic Profile / Verified Wallet / Premium Wallet / Ultimate Wallet
 *     mobile lib/kyc.ts      the same four, plus a drifted tier-2 daily limit (₦100k vs ₦200k)
 *     web Profile.tsx        Unverified / BVN Verified / Full KYC / Premium
 *     web Account.tsx        Tier 0 · Unverified … Tier 3 · Premium
 *     ai/prompts/general.ts  Unverified / Tier 1 (BVN verified) / Tier 2 (Full KYC) / Tier 3 (Premium)
 *
 * Note what that means in practice: "Premium" was Tier 2 on mobile and Tier 3 on web, and the
 * assistant used a fourth vocabulary again. A customer comparing the app with the website, or asking
 * Fin, got different answers about which tier they were on.
 *
 * These are source assertions because the copies are in three separate packages with no shared
 * module between them. A parity test is the convention this codebase already uses for exactly that
 * (see cardParity, dashboardPrefetchParity, dashboardSkeletonGeometry) — the duplication stays, and
 * this makes it safe by failing the moment one copy moves.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * Dynamic import behind a stub DATABASE_URL: `limits.ts` reaches `transferHold` → `db`, which
 * refuses to load without a connection string. The convention used by every other source-reading
 * test in this suite.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { TIER_LIMITS, ACCOUNT_UPGRADE_LABEL, PREMIUM_VIP_LABEL, REGULATORY_TIER_CEILINGS, validateTierLimit } =
  await import("../limits.js");

/** The agreed names. Everything below is checked against this and nothing else. */
const TIER_NAMES: Record<number, string> = {
  0: "Basic",
  1: "Standard",
  2: "Pro",
  3: "Premium",
};

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, "..", ...parts), "utf8");
}
function readRepo(...parts: string[]): string {
  return readFileSync(join(__dirname, "..", "..", "..", ...parts), "utf8");
}

describe("the server is the name of record", () => {
  it.each([0, 1, 2, 3])("tier %i is named as agreed", (tier) => {
    expect(TIER_LIMITS[tier as 0 | 1 | 2 | 3].label).toBe(TIER_NAMES[tier]);
  });

  it("the account upgrade is Ultimate, and is not a tier", () => {
    /*
     * It sits ON TOP of Tier 3 rather than above it — there is no tier 4 — so its name has to be
     * distinguishable from every tier name, or a limit error and a receipt start reading as though
     * the customer had been moved to a tier that does not exist.
     */
    expect(ACCOUNT_UPGRADE_LABEL).toBe("Ultimate");
    for (const name of Object.values(TIER_NAMES)) {
      expect(ACCOUNT_UPGRADE_LABEL).not.toBe(name);
    }
  });

  it("the old constant name still resolves, so no import prints the old word", () => {
    // `PREMIUM_VIP_LABEL` is kept as a deprecated alias rather than deleted: a missed import should
    // fail at review, not ship "Premium VIP" to a customer.
    expect(PREMIUM_VIP_LABEL).toBe(ACCOUNT_UPGRADE_LABEL);
  });
});

describe("every client agrees with it", () => {
  it("the mobile display map uses the same names", () => {
    const kyc = readRepo("pulsepay-mobile", "lib", "kyc.ts");
    for (const name of Object.values(TIER_NAMES)) {
      expect(kyc, `mobile is missing "${name}"`).toContain(`'${name}'`);
    }
  });

  it("the mobile tier-2 daily limit no longer disagrees with the server", () => {
    /*
     * Found while renaming, and worth its own assertion: mobile showed ₦100,000 where the server
     * allows ₦200,000. A customer was being told their own limit was half what it is — the exact
     * failure the server-side docblock describes, reintroduced on the screen that displays it.
     */
    const kyc = readRepo("pulsepay-mobile", "lib", "kyc.ts");
    expect(kyc).toContain("2: { label: 'Pro', perTransaction: 100_000, daily: 200_000");
    expect(TIER_LIMITS[2].daily).toBe(200_000);
  });

  it("neither web page keeps its own vocabulary", () => {
    const profile = readRepo("pulsepay-web", "src", "pages", "Profile.tsx");
    const account = readRepo("pulsepay-web", "src", "pages", "Account.tsx");

    for (const stale of ["BVN Verified", "Full KYC", "Unverified"]) {
      expect(profile, `Profile.tsx still says "${stale}"`).not.toContain(`label: "${stale}"`);
    }
    /*
     * The names no longer appear as literals in either page, and that is the improvement rather than
     * a regression: both kept their OWN copy of the tier table, and both were wrong in the same way —
     * a customer holding the Ultimate grant read "Tier 3 · Pro Tier" because a hardcoded table cannot
     * know about a grant. They now delegate to `lib/accountTier.ts`, which prefers the server's own
     * `effectiveLimits.label` (resolved by `limitsFor`, the same function that enforces the limits)
     * and falls back to one shared table.
     *
     * So the invariant is unchanged — one vocabulary, agreed with the server — and this asserts it
     * where it now lives: the pages must delegate, and the shared table must carry the names.
     */
    for (const [page, src] of [["Profile.tsx", profile], ["Account.tsx", account]] as const) {
      expect(src, `${page} must delegate to the shared helper`).toContain("accountStanding");
      expect(src, `${page} must not keep its own tier vocabulary`).not.toMatch(/label:\s*"(Standard|Pro|Premium)"/);
    }

    const helper = readRepo("pulsepay-web", "src", "lib", "accountTier.ts");
    expect(helper).toContain('1: "Standard"');
    expect(helper).toContain('2: "Pro"');
    expect(helper).toContain('3: "Premium"');
    // And the grant is named as an entitlement, not as a fourth tier.
    expect(helper).toContain('ULTIMATE_LABEL = "Ultimate"');
    // The server's label is preferred, so the badge cannot disagree with the enforced limits.
    expect(helper).toContain("effectiveLimits");
  });

  it("the assistant uses them too, so Fin and the screen cannot disagree", () => {
    const prompt = read("ai", "prompts", "general.ts");
    expect(prompt).toContain("Tier 1 — Standard");
    expect(prompt).toContain('"Tier 2 — Pro"');
    expect(prompt).toContain('"Tier 3 — Premium"');
  });
});

describe("no retired name survives in customer-facing copy", () => {
  /*
   * Scoped to strings, not comments: the docblocks explaining the rename necessarily quote the old
   * words, and an assertion that fails against its own explanation is a trap I have already walked
   * into once in this repo.
   */
  function strings(source: string): string {
    return source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
  }

  it.each([
    ["api-server limits", () => strings(read("limits.ts"))],
    ["api-server routes", () => strings(read("routes", "routes.ts"))],
    ["api-server email", () => strings(read("email.ts"))],
    ["limit upgrade", () => strings(read("limitUpgrade.ts"))],
    ["mobile kyc", () => strings(readRepo("pulsepay-mobile", "lib", "kyc.ts"))],
    ["mobile limit upgrade", () => strings(readRepo("pulsepay-mobile", "app", "limit-upgrade.tsx"))],
  ])("%s has dropped the old wallet names and Premium VIP", (_name, load) => {
    const src = load();
    for (const retired of [
      "Verified Wallet",
      "Premium Wallet",
      "Ultimate Wallet",
      "Basic Profile",
      "Premium VIP",
      // Retired by the Pro/Premium swap. It survived in the KYC-approval EMAIL and in two
      // Tier 3 rejection messages after the tables had already been renamed, which is exactly
      // the kind of leftover a table-only rename leaves behind.
      "Pro Tier",
    ]) {
      expect(src, `still says "${retired}"`).not.toContain(retired);
    }
  });

  it("Tier 3 — Premium is enforced at ₦2,000,000 a day, not at the ₦5,000,000 ceiling", () => {
    /*
     * Asked for explicitly alongside the rename, and worth pinning because the two numbers sit
     * three lines apart in `limits.ts`: ₦2,000,000 is what Tier 3 is ALLOWED, ₦5,000,000 is the most
     * an operator may ever configure. Reading the ceiling as the default would hand every verified
     * customer a limit that is only granted after a compliance review — the grant would stop meaning
     * anything, and a ₦5m debit would clear on identity documents alone.
     */
    expect(TIER_LIMITS[3].daily).toBe(2_000_000);
    expect(TIER_LIMITS[3].perTransaction).toBe(2_000_000);
    expect(REGULATORY_TIER_CEILINGS[3].daily).toBe(5_000_000);
    expect(TIER_LIMITS[3].daily).toBeLessThan(REGULATORY_TIER_CEILINGS[3].daily);

    // And the ceiling stays a ceiling: nothing above it is configurable, from the console or anywhere.
    expect(validateTierLimit(3, "daily", 5_000_001).ok).toBe(false);
    expect(validateTierLimit(3, "daily", 5_000_000).ok).toBe(true);
  });

  it("does not confuse the KYC tier with the FEE tier of the same word", () => {
    /*
     * `pricing.ts` has a `tierLabel` meaning an AMOUNT BAND — "Standard (flat fallback)" — which is
     * unrelated to KYC and must not be renamed along with these. Recorded so the next person
     * grepping for "Standard" does not merge the two concepts.
     */
    const pricing = read("pricing.ts");
    expect(pricing).toContain("tierLabel");
    expect(TIER_LIMITS[1].label).toBe("Standard");
  });
});
