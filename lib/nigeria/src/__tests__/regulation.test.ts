/**
 * The CBN device-change constants, and their label.
 *
 * The label is built by a hand-rolled grouping function (no `Intl`, since Metro/Hermes support
 * depends on the engine build) and must match the server's `formatLimit` output exactly, so a
 * client explanation and a server limit message read the same (`₦20,000`, not `₦20000`).
 * The package's `"test": "vitest run"` script is what runs these tests in the gate. Do not remove it.
 */
import { describe, it, expect } from "vitest";
import {
  CBN_REACTIVATION_DAILY_LIMIT,
  CBN_REACTIVATION_DAILY_LIMIT_LABEL,
  CBN_REACTIVATION_HOURS,
} from "../regulation";

describe("CBN device-change ceiling", () => {
  it("is ₦20,000, the figure the CBN rule names", () => {
    expect(CBN_REACTIVATION_DAILY_LIMIT).toBe(20_000);
  });

  it("applies for 24 hours", () => {
    expect(CBN_REACTIVATION_HOURS).toBe(24);
  });

  /*
   * Asserted as a literal. Comparing against `₦${group(LIMIT)}` would pass for any broken `group`.
   */
  it("renders exactly as the server's formatLimit does", () => {
    expect(CBN_REACTIVATION_DAILY_LIMIT_LABEL).toBe("₦20,000");
  });

  it("carries no decimal part, unlike mobile's formatNaira", () => {
    expect(CBN_REACTIVATION_DAILY_LIMIT_LABEL).not.toContain(".");
  });
});
