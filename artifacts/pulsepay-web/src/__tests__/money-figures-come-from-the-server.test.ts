/**
 * The Money page must not compute a customer's spending from a page of their ledger.
 *
 * `/api/transactions` is keyset-paged and serves 50 rows by default
 * (`TRANSACTION_PAGE_DEFAULT`). The Money page used to fetch it with no `limit` and no
 * paging, then run `summariseMoney`, `spendByCategory`, a 6-month `computeTrends` and a
 * `computePreviousPeriodSpend` over whatever came back. Every figure on the screen was
 * therefore "the newest 50 transactions, whenever they happened" — a window that silently
 * shrinks in calendar terms the more the customer transacts.
 *
 * Three consequences, in order of how badly they misled:
 *
 *   1. The 6-month bar chart FABRICATED history. 50 rows cannot span 6 months for an active
 *      account, so the older months were not drawn as unknown — they were drawn as a
 *      confident zero. The page told a customer who spends every month that five of those
 *      months were empty.
 *   2. The "All time" chip was a straight untruth.
 *   3. "This month" was right only for a customer with fewer than 50 lifetime transactions.
 *
 * `/api/money/summary` and `/api/money/trends` already answered all of this over the whole
 * ledger in Lagos time, and this page just never called them — while Fin, in the same app,
 * did. The same account reported different spending on two routes.
 *
 * These are source-level assertions because the alternative is a full render with a live
 * session and six months of seeded ledger, and what is being protected is which endpoint the
 * arithmetic comes from — a property of the module, not of a rendered frame.
 */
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
    // These four are what produced the fabricated figures. None of them belong on a screen
    // that reports money, because none of them can see past the first page of the ledger.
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
    /*
     * `["completed", "success", "successful", "delivered"]` appeared TWICE in this file, and
     * the server's `isSettled` is the only definition that decides what a customer's total
     * counts. A fifth hand-copied predicate on the client is how the two came to disagree.
     *
     * Note "successful" and "success" were never even persisted — only `completed` is — so
     * the local list was broader than reality as well as duplicated.
     */
    expect(page).not.toContain('"successful"');
  });

  it("fetches only the rows the activity preview displays", () => {
    /*
     * The activity list is the one thing left that needs real rows, and it shows five. It
     * used to be handed the same unbounded 50-row page the totals were built from.
     */
    expect(page).toContain("/api/transactions?limit=5");
    // The unparameterised call is what made the 50-row window invisible at the call site.
    expect(page).not.toContain('queryKey: ["/api/transactions"]');
  });
});

describe("the window is a Lagos month, chosen by the server", () => {
  it("holds the month as a MonthKey from the shared module, not a Date", () => {
    /*
     * A `Date` in the browser's timezone is the same defect the server had: a customer whose
     * device is set to UTC would step onto a different month boundary than the one their
     * figures were computed for. `shiftMonth` is integer arithmetic on {year, month}, so it
     * also cannot land on 31 February.
     */
    expect(page).toContain('from "@workspace/statement-period"');
    expect(page).toContain("currentLagosMonth()");
    expect(page).toContain("shiftMonth(");
  });

  it("labels the window with what the server actually windowed", () => {
    // `summary.periodLabel` wins over the local placeholder. A label formatted here and
    // figures computed there could name different months for an hour after Lagos midnight.
    expect(page).toContain("summary?.periodLabel ??");
  });

  it("takes canGoForward from the server rather than deciding it locally", () => {
    // "Is there a later month" depends on the LAGOS clock. A browser in another timezone
    // would get it wrong on the 1st — the same class of bug as everything else here.
    expect(page).toContain("summary?.canGoForward");
    expect(page).toContain("disabled={!canGoForward}");
  });

  it("hides the navigator when the window is not a single month", () => {
    // The server returns `month: null` for "Last 3 months" and "All time". A navigator
    // displaying a month it is not reporting on is worse than no navigator.
    expect(page).toContain('view.kind === "month" ? view.key : null');
  });
});

describe("the exclusions are still disclosed", () => {
  it("reports the server's excluded counts, not local tallies", () => {
    /*
     * Moving the arithmetic to the server without moving the disclosure would have left a
     * total that disagrees with the transaction list beside it and no longer says why. The
     * two reasons stay separate because they are different claims: an unsettled row MIGHT
     * count later, an internal move never will.
     */
    expect(page).toContain("summary?.excluded?.unsettled");
    expect(page).toContain("summary?.excluded?.internal");
  });

  it("distinguishes no-history-yet from spent-the-same", () => {
    // Both collapse to changePercent 0. Without `hasPrevious` a brand-new account rendered
    // a confident "0%" against a previous month that did not exist.
    expect(page).toContain("comparison.hasPrevious");
  });
});
