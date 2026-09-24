import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const page = read("pages/Money.tsx");

describe("the figures are server-computed", () => {
  it("asks /api/money/summary for the totals", () => {
    expect(page).toContain("/api/money/summary?month=");
    expect(page).toContain("/api/money/summary?period=");
  });

  it("asks /api/money/trends for the chart", () => {
    expect(page).toContain("/api/money/trends?months=6");
  });

  it("no longer sums transactions client-side", () => {
    for (const gone of [
      "summariseMoney(",
      "spendByCategory(",
      "computeTrends(",
      "computePreviousPeriodSpend(",
    ]) {
      expect(page).not.toContain(gone);
    }
  });

  it("does not carry its own copy of the settled-status list", () => {
    expect(page).not.toContain('"successful"');
  });

  it("fetches only the rows the activity preview displays", () => {
    expect(page).toContain("/api/transactions?limit=5");
    expect(page).not.toContain('queryKey: ["/api/transactions"]');
  });
});

describe("the window is a Lagos month, chosen by the server", () => {
  it("holds the month as a MonthKey from the shared module, not a Date", () => {
    expect(page).toContain('from "@workspace/statement-period"');
    expect(page).toContain("currentLagosMonth()");
    expect(page).toContain("shiftMonth(");
  });

  it("labels the window with what the server actually windowed", () => {
    expect(page).toContain("summary?.periodLabel ??");
  });

  it("takes canGoForward from the server rather than deciding it locally", () => {
    expect(page).toContain("summary?.canGoForward");
    expect(page).toContain("disabled={!canGoForward}");
  });

  it("hides the navigator when the window is not a single month", () => {
    expect(page).toContain('view.kind === "month" ? view.key : null');
  });
});

describe("the exclusions are still disclosed", () => {
  it("reports the server's excluded counts, not local tallies", () => {
    expect(page).toContain("summary?.excluded?.unsettled");
    expect(page).toContain("summary?.excluded?.internal");
  });

  it("distinguishes no-history-yet from spent-the-same", () => {
    expect(page).toContain("comparison.hasPrevious");
  });
});
