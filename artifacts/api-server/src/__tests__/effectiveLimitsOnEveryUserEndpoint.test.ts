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
    expect(payload.balanceCap).toBeNull();
  });

  it("labels an ungranted Tier 3 customer Premium, at the enforced ₦2,000,000", () => {
    const payload = effectiveLimitsPayload({ kycTier: 3 });
    expect(payload.label).toBe("Premium");
    expect(payload.daily).toBe(2_000_000);
    expect(payload.balanceCap).toBe(5_000_000);
  });

  it("ignores a grant below Tier 3, exactly as the enforcement does", () => {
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
    const occurrences = src.match(/effectiveLimits: effectiveLimitsPayload\(/g) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
  });

  it("no endpoint rebuilds the block inline", () => {
    for (const [, src] of SITES) {
      expect(src).not.toMatch(/effectiveLimits:\s*\{\s*\n\s*label:/);
    }
  });
});
