import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { lagosParts, formatMonthKey, shiftMonth, currentLagosMonth } from "@workspace/statement-period";

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const routesSource = stripComments(
  readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8").replace(/\r\n/g, "\n"),
);

function handler(anchor: string): string {
  const start = routesSource.indexOf(anchor);
  if (start === -1) throw new Error(`Anchor not found: ${anchor}`);
  const next = routesSource.indexOf("\n  app.", start + anchor.length);
  return routesSource.slice(start, next !== -1 ? next : routesSource.length);
}

const trends = handler('app.get("/api/money/trends"');

describe("the trends window is a Lagos window", () => {
  it("no longer builds its floor with a local-timezone Date constructor", () => {
    expect(trends).not.toContain("now.getMonth() - months + 1");
    expect(trends).not.toMatch(/new Date\(now\.getFullYear\(\)/);
  });

  it("derives both ends of the window from the Lagos calendar", () => {
    expect(trends).toContain("currentLagosMonth(now)");
    expect(trends).toContain("shiftMonth(currentMonth, -(months - 1))");
    expect(trends).toContain("lagosMonthWindow(firstMonth.year, firstMonth.month).from");
    expect(trends).toContain("lagosMonthWindow(currentMonth.year, currentMonth.month).until");
  });

  it("buckets each row by its LAGOS month, not the server's", () => {
    expect(trends).toContain("lagosParts(d)");
    expect(trends).toContain("formatMonthKey({ year: parts.year, month: parts.month })");
    expect(trends).not.toMatch(/d\.getFullYear\(\)/);
    expect(trends).not.toMatch(/d\.getMonth\(\) \+ 1/);
  });

  it("bounds the scan above, rather than filtering the overflow in JavaScript", () => {
    expect(trends).toContain("lt(transactions.createdAt, until)");
    expect(trends).toContain("if (!monthMap[key]) continue;");
  });
});

describe("the trends query reads only what it sums", () => {
  it("projects the five columns the loop touches instead of every column", () => {
    expect(trends).not.toMatch(/db\.select\(\)\.from\(transactions\)/);
    expect(trends).toContain("status: transactions.status");
    expect(trends).toContain("amount: transactions.amount");
    expect(trends).toContain("createdAt: transactions.createdAt");
  });

  it("does not sort a result set it only totals", () => {
    expect(trends).not.toContain("orderBy(desc(transactions.createdAt))");
  });

  it("still excludes unsettled rows and internal moves", () => {
    expect(trends).toContain("isSettled(tx)");
    expect(trends).toContain("categorise(tx)");
    expect(trends).toContain('flow === "internal"');
    expect(trends).toContain("direction: transactions.direction");
  });
});

describe("every month in the range is seeded, so an empty month is a real zero", () => {
  it("seeds a bucket per month from the shared month arithmetic", () => {
    expect(trends).toContain("formatMonthKey(shiftMonth(firstMonth, i))");
  });

  it("the keys it seeds sort chronologically, which is what the response relies on", () => {
    const start = shiftMonth(currentLagosMonth(new Date("2026-11-15T00:00:00Z")), -5);
    const keys = Array.from({ length: 6 }, (_, i) => formatMonthKey(shiftMonth(start, i)));

    expect(keys).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    expect([...keys].sort((a, b) => a.localeCompare(b))).toEqual(keys);
  });
});

describe("the bucket key the handler computes is the Lagos month", () => {
  const bucketOf = (iso: string) => {
    const parts = lagosParts(new Date(iso));
    return formatMonthKey({ year: parts.year, month: parts.month });
  };

  it("puts the first Lagos hour of a month in that month", () => {
    expect(bucketOf("2026-08-31T23:30:00Z")).toBe("2026-09");
  });

  it("puts the last Lagos minute of a month in that month", () => {
    expect(bucketOf("2026-08-31T22:59:00Z")).toBe("2026-08");
  });

  it("rolls the year over at Lagos midnight, not UTC midnight", () => {
    expect(bucketOf("2026-12-31T23:15:00Z")).toBe("2027-01");
  });
});
