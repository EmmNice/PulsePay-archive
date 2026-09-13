/**
 * Every endpoint that returns a user returns the grant-aware limits with it.
 * ─────────────────────────────────────────────────────────────────────────────
 * `effectiveLimits` is how "Ultimate" reaches the customer: `limitsFor` with the grant returns
 * `label: "Ultimate"` and the ₦5,000,000 figures, and the clients prefer it over their own tier table
 * precisely because a hardcoded table cannot know about a per-customer grant.
 *
 * It was built on `GET /api/auth/user` alone. The mobile app hydrates its user from
 * `GET /api/auth/me` (on launch and on every refresh) and from the login response — neither of which
 * had it — so on mobile the field was ALWAYS undefined, every screen fell back to the tier table, and
 * a customer holding the grant read "Tier 3 · Premium" on their account screen while the
 * limit-upgrade screen, which asks a different endpoint, correctly said their account was Ultimate.
 *
 * That is a whole-endpoint omission, so it is pinned two ways: the derivation is asserted directly,
 * and the three serialisation sites are asserted to use the shared helper rather than each deciding
 * for themselves. `toSafeUser` cannot host it — that module is deliberately free of anything reaching
 * `./db`, and `limits.ts` needs a connection — which is exactly why the copies drifted.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { effectiveLimitsPayload } = await import("../limits.js");

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, "..", ...parts), "utf8");
}

describe("effectiveLimitsPayload is grant-aware", () => {
  it("labels a granted Tier 3 customer Ultimate, with the granted ceilings", () => {
    const payload = effectiveLimitsPayload({
      kycTier: 3,
      premiumVipDailyNgn: "5000000.00",
      premiumVipPerTxnNgn: "5000000.00",
      premiumVipBalanceUncapped: true,
    });
    expect(payload.label).toBe("Ultimate");
    expect(payload.daily).toBe(5_000_000);
    // Uncapped serialises as null, which is what the clients read as "No limit" — JSON would turn
    // Infinity into null anyway, so this is the honest wire form rather than an accident.
    expect(payload.balanceCap).toBeNull();
  });

  it("labels an ungranted Tier 3 customer Premium, at the enforced ₦2,000,000", () => {
    const payload = effectiveLimitsPayload({ kycTier: 3 });
    expect(payload.label).toBe("Premium");
    expect(payload.daily).toBe(2_000_000);
    expect(payload.balanceCap).toBe(5_000_000);
  });

  it("ignores a grant below Tier 3, exactly as the enforcement does", () => {
    // Mirrors applyPremiumVip: a stale grant on a demoted account must not present an entitlement
    // the server would refuse.
    const payload = effectiveLimitsPayload({ kycTier: 2, premiumVipDailyNgn: "5000000.00" });
    expect(payload.label).toBe("Pro");
    expect(payload.daily).toBe(200_000);
  });

  it("never throws on a partial row, because it runs on every user serialisation", () => {
    expect(() => effectiveLimitsPayload({})).not.toThrow();
    expect(effectiveLimitsPayload({}).label).toBe("Basic");
  });
});

describe("all three user endpoints use the shared derivation", () => {
  const SITES: Array<[string, string]> = [
    ["GET /api/auth/user", read("routes", "routes.ts")],
    ["GET /api/auth/me and POST /api/auth/login", read("localAuth.ts")],
  ];

  it.each(SITES)("%s serialises effectiveLimits", (_name, src) => {
    expect(src).toContain("effectiveLimits: effectiveLimitsPayload(");
  });

  it("localAuth returns it from BOTH the login response and /api/auth/me", () => {
    const src = read("localAuth.ts");
    // Two call sites, not one: the client sets its user from the login response too, so a single
    // call site would leave the badge wrong until the next refresh.
    const occurrences = src.match(/effectiveLimits: effectiveLimitsPayload\(/g) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
  });

  it("no endpoint rebuilds the block inline", () => {
    /*
     * The original inline version read `label: effective.label` after calling `limitsFor` by hand.
     * Rebuilding it is how one endpoint comes to have it and another not.
     */
    for (const [, src] of SITES) {
      expect(src).not.toMatch(/effectiveLimits:\s*\{\s*\n\s*label:/);
    }
  });
});
