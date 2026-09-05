/**
 * `/api/money/trends` bucketed a Lagos customer's spending into the SERVER's months.
 *
 * ## The defect
 *
 * `/api/money/summary` was fixed to use Lagos calendar boundaries — the long note in that
 * handler explains why every boundary in the money analytics has to be one. `/api/money/trends`
 * was never brought along. It built its window floor with `new Date(now.getFullYear(),
 * now.getMonth() - months + 1, 1)` and decided which bar a row belonged to with
 * `${d.getFullYear()}-${d.getMonth() + 1}` — both of which read the process timezone.
 *
 * On a UTC host, which is the default for a container and what this deployment runs, that
 * bucket boundary sits at 00:00 UTC = 01:00 WAT. So money a Lagos customer moved between
 * midnight and 1am on the 1st was drawn on the PREVIOUS month's bar, while the totals
 * rendered directly above the chart — already Lagos-correct — counted it in the current
 * month. Two figures on one screen, derived from one ledger, disagreeing by that
 * transaction, with nothing on screen explaining why.
 *
 * This is not a rounding difference: for the customer who tops up just after midnight on
 * payday, it is the whole point of the chart.
 *
 * ## Why the web page made this urgent
 *
 * Web's Money page used to compute its own 6-month chart from the newest 50 transactions,
 * which fabricated zero bars for older months. Pointing it at `/api/money/trends` fixed that
 * — but it also meant the chart inherited whatever `/trends` believed a month was, so the
 * boundary had to be right first.
 *
 * ## What these pin
 *
 * Source-level, deliberately. The defect was a timezone-dependent expression, and
 * reproducing it in a test means running the suite under a non-Lagos `TZ` and seeding a
 * database — whereas the fix is simply "which function computes the bucket key". The Lagos
 * arithmetic itself is already covered by `lagosMonthWindow.test.ts`; what is unpinned is
 * whether this handler calls it.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { lagosParts, formatMonthKey, shiftMonth, currentLagosMonth } from "@workspace/statement-period";

/**
 * Comments stripped before any source assertion.
 *
 * The docblocks in the handler describe the very bug being asserted against, in the same
 * words. Asserting over them would confirm that the explanation exists rather than that the
 * code does — a mistake an earlier round of these tests in this repo actually made.
 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const routesSource = stripComments(
  readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8").replace(/\r\n/g, "\n"),
);

/** Slice one handler, ending at the next top-level `app.` registration. */
function handler(anchor: string): string {
  const start = routesSource.indexOf(anchor);
  if (start === -1) throw new Error(`Anchor not found: ${anchor}`);
  const next = routesSource.indexOf("\n  app.", start + anchor.length);
  return routesSource.slice(start, next !== -1 ? next : routesSource.length);
}

const trends = handler('app.get("/api/money/trends"');

describe("the trends window is a Lagos window", () => {
  it("no longer builds its floor with a local-timezone Date constructor", () => {
    /*
     * The exact expression that made the chart timezone-dependent. `getFullYear` /
     * `getMonth` read the process timezone, so the same ledger produced different bars
     * depending on where the container happened to be running.
     */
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
    // The other half of the defect. A correct floor with a local bucket key would still
    // misattribute the row; both had to move.
    expect(trends).toContain("lagosParts(d)");
    expect(trends).toContain("formatMonthKey({ year: parts.year, month: parts.month })");
    expect(trends).not.toMatch(/d\.getFullYear\(\)/);
    expect(trends).not.toMatch(/d\.getMonth\(\) \+ 1/);
  });

  it("bounds the scan above, rather than filtering the overflow in JavaScript", () => {
    /*
     * The query previously ran to the end of time and leaned on `if (!monthMap[key]) continue`
     * to drop anything past the current month. Correct, but it fetched future-dated rows — a
     * clock-skewed webhook, a backfill — out of the database in order to throw them away.
     *
     * The guard is deliberately KEPT as well: it is what makes a row that somehow lands
     * outside the seeded buckets a no-op instead of a crash.
     */
    expect(trends).toContain("lt(transactions.createdAt, until)");
    expect(trends).toContain("if (!monthMap[key]) continue;");
  });
});

describe("the trends query reads only what it sums", () => {
  it("projects the five columns the loop touches instead of every column", () => {
    // `select()` fetched all fifteen — references, balance snapshots, notes, admin ids — for
    // a loop that reads four. /summary was narrowed this way already; /trends was left behind.
    expect(trends).not.toMatch(/db\.select\(\)\.from\(transactions\)/);
    expect(trends).toContain("status: transactions.status");
    expect(trends).toContain("amount: transactions.amount");
    expect(trends).toContain("createdAt: transactions.createdAt");
  });

  it("does not sort a result set it only totals", () => {
    // Order cannot affect a sum, so `orderBy(desc(createdAt))` was pure cost.
    expect(trends).not.toContain("orderBy(desc(transactions.createdAt))");
  });

  it("still excludes unsettled rows and internal moves", () => {
    // Guarding the optimisation: narrowing the projection must not drop the columns the
    // classification needs. `status` and `direction` are read by exactly these two.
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
    /*
     * The handler returns `Object.entries(monthMap).sort((a, b) => a[0].localeCompare(b[0]))`.
     * That is only chronological because `formatMonthKey` zero-pads the month — "2026-09"
     * before "2026-10". An unpadded "2026-9" would sort after it and silently reorder the
     * chart, so this is worth pinning against the real function rather than assumed.
     */
    const start = shiftMonth(currentLagosMonth(new Date("2026-11-15T00:00:00Z")), -5);
    const keys = Array.from({ length: 6 }, (_, i) => formatMonthKey(shiftMonth(start, i)));

    expect(keys).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    expect([...keys].sort((a, b) => a.localeCompare(b))).toEqual(keys);
  });
});

describe("the bucket key the handler computes is the Lagos month", () => {
  /**
   * The behaviour the source assertions above stand in for, exercised directly on the shared
   * helper the handler now calls.
   */
  const bucketOf = (iso: string) => {
    const parts = lagosParts(new Date(iso));
    return formatMonthKey({ year: parts.year, month: parts.month });
  };

  it("puts the first Lagos hour of a month in that month", () => {
    // 00:30 WAT on 1 September is 23:30 UTC on 31 August. The old key said August.
    expect(bucketOf("2026-08-31T23:30:00Z")).toBe("2026-09");
  });

  it("puts the last Lagos minute of a month in that month", () => {
    // 23:59 WAT on 31 August is 22:59 UTC the same day — both agree here, which is why the
    // defect was easy to miss: it only showed up in a one-hour window each month.
    expect(bucketOf("2026-08-31T22:59:00Z")).toBe("2026-08");
  });

  it("rolls the year over at Lagos midnight, not UTC midnight", () => {
    expect(bucketOf("2026-12-31T23:15:00Z")).toBe("2027-01");
  });
});
