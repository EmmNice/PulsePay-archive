/**
 * The revenue tab shows what the platform actually earned.
 *
 * Reported as "see the revenue, make sure it actually real not mock". It was real — a
 * `platform_revenue` ledger with a row written at each fee — but two things made it look
 * otherwise, and one of them was a genuine reporting error:
 *
 *   • ₦61.32 of gross fees rendered as "₦0.06k", because the card divided by 1000
 *     unconditionally. A real figure, formatted into something that looks like a stub.
 *   • The server computed `totalProfit` and `totalProviderCost`; this file's response type
 *     omitted both, so they were dropped on arrival and never rendered. The tab showed
 *     gross fees under a label that reads like earnings.
 *
 * Asserted against the source because there is no admin harness here, and because the
 * failure is a missing type member and a formatting expression — both invisible at runtime
 * until somebody reads the number and disbelieves it.
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
const ADMIN = read("src/pages/Admin.tsx");

/** Comments quote the old bugs verbatim, so negative assertions must ignore them. */
const codeOnly = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const ADMIN_CODE = codeOnly(ADMIN);

describe("the numbers the server computes are not thrown away", () => {
  it("declares totalProfit and totalProviderCost on the analytics response", () => {
    // Both are returned by GET /api/admin/revenue/analytics. Omitting them from the type is
    // how they came to be fetched, parsed and discarded.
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
    /*
     * "Platform Fees" was ambiguous enough to be read as profit. "Gross Fees" with an
     * explicit "not profit" hint cannot be.
     */
    expect(ADMIN_CODE).toContain("Gross Fees");
    expect(ADMIN_CODE).toMatch(/before provider cost\. Not profit/i);
  });
});

describe("small real amounts are shown as real amounts", () => {
  it("REGRESSION: no unconditional divide-by-1000 on the revenue cards", () => {
    /*
     * The exact expression that turned ₦61.32 into ₦0.06k. Asserted as an absence, because
     * the output is a plausible-looking string — nothing errors, the number is simply
     * unbelievable.
     */
    expect(ADMIN_CODE).not.toContain("summary.totalRevenue / 1000");
    expect(ADMIN_CODE).not.toContain("summary.totalVolume / 1000");
  });

  it("routes the revenue cards through the shared formatter", () => {
    expect(ADMIN_CODE).toContain("adminMoney(revenueAnalytics.summary.totalRevenue)");
    expect(ADMIN_CODE).toContain("adminMoney(revenueAnalytics.summary.totalProfit)");
    expect(ADMIN_CODE).toContain("adminMoney(revenueAnalytics.summary.totalVolume)");
  });

  it("the formatter keeps kobo below a thousand and abbreviates above it", () => {
    /*
     * Executed rather than pattern-matched: the whole point is the boundary behaviour, and a
     * regex over the source cannot tell whether ₦61.32 survives.
     */
    const match = ADMIN.match(/function adminMoney\(value: number\): string \{[\s\S]*?\n\}/);
    expect(match, "adminMoney not found").toBeTruthy();
    // The two type annotations are the only TypeScript in the body, so dropping them yields
    // runnable JavaScript — and running the REAL source is the point.
    const js = match![0].replace("(value: number): string", "(value)");
    // eslint-disable-next-line no-new-func
    const adminMoney = new Function(`${js}; return adminMoney;`)() as (n: number) => string;

    // The reported case.
    expect(adminMoney(61.32)).toBe("₦61.32");
    expect(adminMoney(181.36)).toBe("₦181.36");
    // Not rounded away to nothing.
    expect(adminMoney(0.06)).toBe("₦0.06");
    expect(adminMoney(0)).toBe("₦0.00");
    // Abbreviated only where the digits stop carrying information.
    expect(adminMoney(95_399.7)).toBe("₦95.4k");
    expect(adminMoney(2_500_000)).toBe("₦2.50m");
    // A negative margin is a real state and must not render as a blank or a crash.
    expect(adminMoney(-40)).toBe("₦-40.00");
    // Non-finite input cannot produce "₦NaN" on a money screen.
    expect(adminMoney(NaN)).toBe("₦0.00");
    expect(adminMoney(Infinity)).toBe("₦0.00");
  });
});
