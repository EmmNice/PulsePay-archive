import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
const ADMIN = read("src/pages/Admin.tsx");

const codeOnly = (source: string): string =>
  source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

const ADMIN_CODE = codeOnly(ADMIN);

describe("the numbers the server computes are not thrown away", () => {
  it("declares totalProfit and totalProviderCost on the analytics response", () => {
    const summary = ADMIN.slice(
      ADMIN.indexOf("/api/admin/revenue/analytics") - 1200,
      ADMIN.indexOf("/api/admin/revenue/analytics"),
    );
    expect(summary).toContain("totalProfit");
    expect(summary).toContain("totalProviderCost");
  });

  it("renders net profit, not only gross fees", () => {
    expect(ADMIN_CODE).toContain("Net Profit");
    expect(ADMIN_CODE).toContain("summary.totalProfit");
  });

  it("does not label gross fees as though they were earnings", () => {
    expect(ADMIN_CODE).toContain("Gross Fees");
    expect(ADMIN_CODE).toMatch(/before provider cost\. Not profit/i);
  });
});

describe("small real amounts are shown as real amounts", () => {
  it("REGRESSION: no unconditional divide-by-1000 on the revenue cards", () => {
    expect(ADMIN_CODE).not.toContain("summary.totalRevenue / 1000");
    expect(ADMIN_CODE).not.toContain("summary.totalVolume / 1000");
  });

  it("routes the revenue cards through the shared formatter", () => {
    expect(ADMIN_CODE).toContain("adminMoney(revenueAnalytics.summary.totalRevenue)");
    expect(ADMIN_CODE).toContain("adminMoney(revenueAnalytics.summary.totalProfit)");
    expect(ADMIN_CODE).toContain("adminMoney(revenueAnalytics.summary.totalVolume)");
  });

  it("the formatter keeps kobo below a thousand and abbreviates above it", () => {
    const match = ADMIN.match(/function adminMoney\(value: number\): string \{[\s\S]*?\n\}/);
    expect(match, "adminMoney not found").toBeTruthy();
    const js = match![0].replace("(value: number): string", "(value)");
    // eslint-disable-next-line no-new-func
    const adminMoney = new Function(`${js}; return adminMoney;`)() as (n: number) => string;

    expect(adminMoney(61.32)).toBe("₦61.32");
    expect(adminMoney(181.36)).toBe("₦181.36");
    expect(adminMoney(0.06)).toBe("₦0.06");
    expect(adminMoney(0)).toBe("₦0.00");
    expect(adminMoney(95_399.7)).toBe("₦95.4k");
    expect(adminMoney(2_500_000)).toBe("₦2.50m");
    expect(adminMoney(-40)).toBe("₦-40.00");
    expect(adminMoney(NaN)).toBe("₦0.00");
    expect(adminMoney(Infinity)).toBe("₦0.00");
  });
});
