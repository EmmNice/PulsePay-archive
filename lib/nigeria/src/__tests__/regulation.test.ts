/**
 * The CBN device-change constants, and the one thing about them that can silently rot.
 *
 * The number itself is safe — it is a single `const` and TypeScript will find every reader.
 * What is not safe is the LABEL: it is derived by a hand-rolled grouping function (no `Intl`,
 * because Metro/Hermes' support depends on how the engine was built), and it exists to match
 * the server's `formatLimit` output exactly so that a client's explanation and a
 * server-generated limit message read identically.
 *
 * If the grouping regex is edited, or the constant changes magnitude, the two drift apart and
 * nothing else in the workspace notices — the customer just reads `₦20000` on one screen and
 * `₦20,000` on another. That is the "same number, two formats" defect this codebase has
 * already written up twice (`airtime.tsx`, `card-detail.tsx`), so it is pinned here.
 *
 * ## This package did not run its tests until now
 *
 * Worth recording, because it is the reason to check rather than assume. `lib/nigeria` had
 * four test files and **no `test` script**, and it is not covered by any other package's
 * vitest config — `pulsepay-web`'s is the only one in the workspace and its `include` is
 * rooted at `pulsepay-web/src`. So `banks.test.ts`, `discos.test.ts` and `nigeria.test.ts`
 * — 56 assertions over the bank brand table, the DISCO list and all 774 LGAs — had never
 * executed in the gate, and this file would have joined them.
 *
 * A `"test": "vitest run"` script was added to the package alongside this file, which is
 * what makes `pnpm -r --if-present run test` pick the directory up. All 60 assertions pass;
 * none of them had rotted. Do not remove that script.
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
   * Asserted as a literal rather than against a re-derivation of the same grouping logic.
   * Comparing the label to `₦${group(LIMIT)}` would pass for any broken `group`, which is the
   * shape of assertion that looks thorough and proves nothing.
   */
  it("renders exactly as the server's formatLimit does", () => {
    expect(CBN_REACTIVATION_DAILY_LIMIT_LABEL).toBe("₦20,000");
  });

  it("carries no decimal part, unlike mobile's formatNaira", () => {
    expect(CBN_REACTIVATION_DAILY_LIMIT_LABEL).not.toContain(".");
  });
});
