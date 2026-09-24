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
    expect(trendPresentation({ changePercent: 0, direction: "same", hasPrevious: true })).toEqual({
      label: "Flat",
      tone: "muted",
    });
  });

  it("carries the direction in the label, not only in the colour", () => {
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
    expect(trendPresentation({ changePercent: 40, direction: "up", hasPrevious: true }).tone).toBe(
      "warning",
    );
    expect(trendPresentation({ changePercent: 40, direction: "down", hasPrevious: true }).tone).toBe(
      "success",
    );
  });

  it("shows the magnitude without a sign, since the arrow carries the sign", () => {
    expect(trendPresentation({ changePercent: -8, direction: "down", hasPrevious: true }).label).not.toContain("-");
  });

  it("falls back to New for an older server that omits hasPrevious", () => {
    expect(trendPresentation({ changePercent: 0, direction: "same" }).label).toBe("New");
  });

  it("reports a real move even when hasPrevious is absent", () => {
    expect(trendPresentation({ changePercent: 15, direction: "up" }).label).toBe("↑ 15%");
  });

  it("never throws and never renders an em-dash", () => {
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
    expect(page).not.toContain('trend.changePercent > 0 ? "+" : ""');
  });

  it("declares hasPrevious, so the field stops being discarded", () => {
    expect(page).toContain("periodComparison?: PeriodComparison");
    expect(read(WEB, "features", "fin", "finTrend.ts")).toContain("hasPrevious");
  });

  it("stops marking optional summary fields as required", () => {
    expect(page).toContain("dailyAverage?: number");
    expect(page).not.toMatch(/dailyAverage:\s*number;/);
  });

  it("labels the cell with what is being compared", () => {
    expect(page).toContain('label="vs last mo."');
  });
});

describe("the two clients agree", () => {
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
      expect(src.slice(upIndex, upIndex + 140), name).toContain("warning");
    }
  });

  it("agree on the at-bottom threshold, so following behaves the same", () => {
    expect(read(WEB, "pages", "MoneyAI.tsx")).toContain("AT_BOTTOM_THRESHOLD_PX = 96");
    expect(read(MOBILE, "app", "(tabs)", "fin.tsx")).toContain("AT_BOTTOM_THRESHOLD_PX = 96");
  });

  it("both offer a way back to the latest message", () => {
    expect(read(WEB, "pages", "MoneyAI.tsx")).toContain('data-testid="button-jump-latest"');
    expect(read(MOBILE, "app", "(tabs)", "fin.tsx")).toContain('testID="button-jump-latest"');
  });

  it("mobile no longer follows the thread unconditionally", () => {
    const finTab = read(MOBILE, "app", "(tabs)", "fin.tsx");
    expect(finTab).toContain("messages.length > 0 && atBottom");
  });
});
