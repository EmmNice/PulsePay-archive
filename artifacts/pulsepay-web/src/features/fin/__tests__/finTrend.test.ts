/**
 * The trend cell, and the em-dash that read as a bug.
 *
 * ## The defect this pins
 *
 * `GET /api/money/summary` sends `hasPrevious: previousPeriodOut > 0`, with a comment on the
 * server explaining exactly why it exists: without it "the client cannot tell 'no history to
 * compare yet' (a new account) from 'spent exactly the same as last period' — both otherwise
 * collapse to changePercent 0 / direction 'same', which rendered as a bare '—'".
 *
 * The mobile client acted on that and got `trendPresentation`. **The web client's
 * `MoneySummaryData` type simply omitted the field**, so the information arrived on every
 * request and was discarded, and the cell formatted the comparison inline:
 *
 *     value={trend ? `${trend.changePercent > 0 ? "+" : ""}${trend.changePercent}%` : "—"}
 *
 * So on web a new account and a flat month both showed `—`, which tells the customer nothing and
 * reads as broken. That is the report that prompted the mobile fix; web never received it.
 *
 * ## Why the assertions are mostly about the three cases
 *
 * "No prior period", "no change" and "a real move" are three different facts. Collapsing any two
 * of them is the whole defect, so each is asserted separately — and the older-server case is
 * asserted too, because the safe reading there is "New" rather than claiming a comparison
 * against a period we cannot confirm existed.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { trendPresentation } from "../finTrend";

const WEB = join(__dirname, "..", "..", "..");
const MOBILE = join(WEB, "..", "..", "pulsepay-mobile");
const read = (...p: string[]) => readFileSync(join(...p), "utf8");

describe("trendPresentation", () => {
  it("says New when there is no prior period to compare", () => {
    expect(trendPresentation({ changePercent: 0, direction: "same", hasPrevious: false })).toEqual({
      label: "New",
      tone: "muted",
    });
  });

  it("says Flat when a prior period existed and spending did not move", () => {
    /*
     * The case that shared an em-dash with "New". A customer who spent the same two months
     * running has information; a customer with one month of history has none. Same rendering for
     * both was the bug.
     */
    expect(trendPresentation({ changePercent: 0, direction: "same", hasPrevious: true })).toEqual({
      label: "Flat",
      tone: "muted",
    });
  });

  it("carries the direction in the label, not only in the colour", () => {
    /*
     * The arrow is inside the label so the direction survives without colour — which matters for
     * a red/green deficiency and for reading in sunlight. The web cell used to rely on a tinted
     * value plus a separate icon.
     */
    expect(trendPresentation({ changePercent: 12, direction: "up", hasPrevious: true })).toEqual({
      label: "↑ 12%",
      tone: "warning",
    });
    expect(trendPresentation({ changePercent: -8, direction: "down", hasPrevious: true })).toEqual({
      label: "↓ 8%",
      tone: "success",
    });
  });

  it("treats spending UP as the warning and DOWN as the good news", () => {
    // Money leaving faster is the thing worth noticing.
    expect(trendPresentation({ changePercent: 40, direction: "up", hasPrevious: true }).tone).toBe(
      "warning",
    );
    expect(trendPresentation({ changePercent: 40, direction: "down", hasPrevious: true }).tone).toBe(
      "success",
    );
  });

  it("shows the magnitude without a sign, since the arrow carries the sign", () => {
    // "↓ -8%" is a double negative. The absolute value is what belongs beside an arrow.
    expect(trendPresentation({ changePercent: -8, direction: "down", hasPrevious: true }).label).not.toContain("-");
  });

  it("falls back to New for an older server that omits hasPrevious", () => {
    /*
     * Absent, not false. Claiming "Flat" against a period we cannot confirm existed would be
     * asserting something we do not know, so the non-alarming reading wins.
     */
    expect(trendPresentation({ changePercent: 0, direction: "same" }).label).toBe("New");
  });

  it("reports a real move even when hasPrevious is absent", () => {
    // A non-zero change is evidence of a prior period on its own.
    expect(trendPresentation({ changePercent: 15, direction: "up" }).label).toBe("↑ 15%");
  });

  it("never throws and never renders an em-dash", () => {
    /*
     * The em-dash is the specific thing being removed. Whatever arrives, the cell now says
     * something a customer can read.
     */
    for (const input of [
      undefined,
      null,
      { changePercent: 0, direction: "" },
      { changePercent: Number.NaN, direction: "sideways" },
      { changePercent: 5, direction: "unknown-direction", hasPrevious: true },
    ]) {
      const out = trendPresentation(input as any);
      expect(out.label).toBeTruthy();
      expect(out.label).not.toBe("—");
    }
  });
});

describe("the web cell actually uses it", () => {
  const page = read(WEB, "pages", "MoneyAI.tsx");

  it("derives the presentation instead of formatting the comparison inline", () => {
    expect(page).toContain("trendPresentation(summaryData?.periodComparison)");
    // The old inline formatting, which is what produced the bare em-dash.
    expect(page).not.toContain('trend.changePercent > 0 ? "+" : ""');
  });

  it("declares hasPrevious, so the field stops being discarded", () => {
    expect(page).toContain("periodComparison?: PeriodComparison");
    expect(read(WEB, "features", "fin", "finTrend.ts")).toContain("hasPrevious");
  });

  it("stops marking optional summary fields as required", () => {
    /*
     * `dailyAverage` and `periodComparison` were declared required while the server omits them
     * for an account with no history — a type that lied about the API in exactly the case the
     * cell has to handle.
     */
    expect(page).toContain("dailyAverage?: number");
    expect(page).not.toMatch(/dailyAverage:\s*number;/);
  });

  it("labels the cell with what is being compared", () => {
    // "Trend" does not say against what. Mobile already said "vs last mo.".
    expect(page).toContain('label="vs last mo."');
  });
});

describe("the two clients agree", () => {
  /*
   * There is no shared package between web and mobile — the same reason `parseFinBlocks` and the
   * Fin mark geometry are duplicated. So the copies are asserted against each other rather than
   * left to drift, which is what happened here in the first place: mobile got the fix and web
   * did not.
   */
  const mobileLogic = read(MOBILE, "lib", "aiLogic.ts");
  const webTrend = read(WEB, "features", "fin", "finTrend.ts");

  it("produce the same four labels", () => {
    for (const label of ["New", "Flat", "↑ ", "↓ "]) {
      expect(mobileLogic, `mobile: ${label}`).toContain(label);
      expect(webTrend, `web: ${label}`).toContain(label);
    }
  });

  it("agree on which direction is the warning", () => {
    for (const [name, src] of [
      ["mobile", mobileLogic],
      ["web", webTrend],
    ] as const) {
      const upIndex = src.indexOf("=== 'up'") >= 0 ? src.indexOf("=== 'up'") : src.indexOf('=== "up"');
      expect(upIndex, name).toBeGreaterThan(-1);
      // The warning tone is returned in the same branch as the up direction.
      expect(src.slice(upIndex, upIndex + 140), name).toContain("warning");
    }
  });

  it("agree on the at-bottom threshold, so following behaves the same", () => {
    /*
     * Mobile had no threshold at all — it followed every message unconditionally, which the web
     * comment calls "the most irritating thing a chat can do". Both are 96 now.
     */
    expect(read(WEB, "pages", "MoneyAI.tsx")).toContain("AT_BOTTOM_THRESHOLD_PX = 96");
    expect(read(MOBILE, "app", "(tabs)", "fin.tsx")).toContain("AT_BOTTOM_THRESHOLD_PX = 96");
  });

  it("both offer a way back to the latest message", () => {
    expect(read(WEB, "pages", "MoneyAI.tsx")).toContain('data-testid="button-jump-latest"');
    expect(read(MOBILE, "app", "(tabs)", "fin.tsx")).toContain('testID="button-jump-latest"');
  });

  it("mobile no longer follows the thread unconditionally", () => {
    // The specific regression: `if (messages.length > 0) scrollToEnd()` on every change.
    const finTab = read(MOBILE, "app", "(tabs)", "fin.tsx");
    expect(finTab).toContain("messages.length > 0 && atBottom");
  });
});
