/**
 * 9PSB's real `GET /vas/api/v1/topup/dataPlans` response, as the fixture.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## Why a captured payload rather than invented cases
 *
 * The bug this pins was invisible to hand-written tests because nobody would invent the string
 * that caused it. 9PSB returns validity values in three different shapes in the SAME response:
 *
 *   "1day" / "7days" / "30days"   a day count, sometimes capitalised as "2Days"
 *   "XT300Wkly" / "XD500Wkly"     weekly, abbreviated, with a PRICE code in front of it
 *   "XD1000Mthly"                 monthly, abbreviated, same shape
 *
 * `parseValidityDays` read the first shape and returned null for the other two. Null buckets to
 * `monthly`, so the four **weekly** MTN plans in this payload were filed under Monthly: a customer
 * filtering by "Weekly" could not see plans that are weekly, and found them under a heading that
 * was wrong about them. `classifyCadence` had the identical gap independently.
 *
 * The `Mthly` plans were ALSO unparsed and happened to land correctly, because monthly is the
 * fallback. That is the worst version of this kind of bug — half the cases silently right, so the
 * output looks broadly plausible and nothing draws attention to the mechanism.
 *
 * So the fixture is the operator's actual payload, verbatim. Anything that changes how these
 * fourteen strings are read has to change this file.
 */
import { describe, expect, it } from "vitest";
import { bucketForDays, classifyCadence, parseValidityDays, splitBundleName } from "../dataPlans";

/**
 * Verbatim from the payload 9PSB sent, trimmed to the distinct shapes.
 *
 * `expectedDays`/`expectedBucket` are what the value MEANS, decided from the abbreviation rather
 * than from what the code happened to return.
 */
const PLANS = [
  { productId: "MTN-75MB-1", dataBundle: "75MB", amount: "100", validity: "1day", days: 1, bucket: "day1" },
  { productId: "MTN-200MB-2", dataBundle: "200MB", amount: "200", validity: "2days", days: 2, bucket: "day2_3" },
  { productId: "MTN-XT300-37", dataBundle: "XT300", amount: "300", validity: "XT300Wkly", days: 7, bucket: "weekly" },
  { productId: "MTN-XD300-45", dataBundle: "XD300", amount: "300", validity: "XD300Wkly", days: 7, bucket: "weekly" },
  { productId: "MTN-350MB-19", dataBundle: "350MB", amount: "300", validity: "7days", days: 7, bucket: "weekly" },
  { productId: "MTN-2.5GB-27", dataBundle: "2.5GB", amount: "500", validity: "2days", days: 2, bucket: "day2_3" },
  { productId: "MTN-750MB-28", dataBundle: "750MB", amount: "500", validity: "14days", days: 14, bucket: "monthly" },
  { productId: "MTN-XT500-38", dataBundle: "XT500", amount: "500", validity: "XT500Wkly", days: 7, bucket: "weekly" },
  { productId: "MTN-2GB-55", dataBundle: "2GB", amount: "500", validity: "2Days", days: 2, bucket: "day2_3" },
  { productId: "MTN-XD500-46", dataBundle: "XD500", amount: "500", validity: "XD500Wkly", days: 7, bucket: "weekly" },
  { productId: "MTN-XD1000-47", dataBundle: "XD1000", amount: "1000", validity: "XD1000Mthly", days: 30, bucket: "monthly" },
  { productId: "MTN-1.5GB-4", dataBundle: "1.5GB", amount: "1000", validity: "30days", days: 30, bucket: "monthly" },
  { productId: "MTN-XT1000-39", dataBundle: "XT1000", amount: "1000", validity: "XT1000Mthly", days: 30, bucket: "monthly" },
  { productId: "MTN-XT2000-40", dataBundle: "XT2000", amount: "2000", validity: "XT2000Mthly", days: 30, bucket: "monthly" },
  { productId: "MTN-XD2000-48", dataBundle: "XD2000", amount: "2000", validity: "XD2000Mthly", days: 30, bucket: "monthly" },
  { productId: "MTN-10GB-22", dataBundle: "10GB", amount: "3000", validity: "30days", days: 30, bucket: "monthly" },
] as const;

describe("every validity string 9PSB actually sends is understood", () => {
  it.each(PLANS)("$validity → $days days", ({ validity, days }) => {
    expect(parseValidityDays(validity)).toBe(days);
  });

  it("leaves nothing unparsed", () => {
    /*
     * The guard that matters most. A single null here means at least one real plan is being filed
     * by the fallback rather than by its stated validity — which is exactly how the weekly bundles
     * ended up under Monthly.
     */
    const unparsed = PLANS.filter((p) => parseValidityDays(p.validity) === null).map((p) => p.validity);
    expect(unparsed, `9PSB validity values this build cannot read: ${unparsed.join(", ")}`).toEqual([]);
  });
});

describe("the abbreviated forms, which were the bug", () => {
  it("reads Wkly as one week — NOT as the number in front of it", () => {
    /*
     * The trap. In "XT300Wkly" the 300 is the plan's price code (XtraTalk ₦300). Reusing the
     * `(\d+)\s*week` shape, or expanding "Wkly" to the word "week" in place, reads it as 300 weeks
     * and files a weekly bundle under `extended` with a five-and-a-half-year validity.
     */
    expect(parseValidityDays("XT300Wkly")).toBe(7);
    expect(parseValidityDays("XD2000Mthly")).toBe(30);
    expect(parseValidityDays("XT2000Mthly")).not.toBe(2000 * 30);
  });

  it("still honours a spelled-out count, so the abbreviation shortcut has not taken over", () => {
    expect(parseValidityDays("2 weeks")).toBe(14);
    expect(parseValidityDays("3 months")).toBe(90);
  });

  it("puts weekly plans in the weekly bucket, where a customer filtering Weekly will find them", () => {
    const weeklyPlans = PLANS.filter((p) => p.bucket === "weekly");
    expect(weeklyPlans.length).toBeGreaterThan(0);
    for (const p of weeklyPlans) {
      expect(bucketForDays(parseValidityDays(p.validity)), `${p.validity} is in the wrong bucket`).toBe("weekly");
    }
  });

  it("classifyCadence agrees with parseValidityDays about the abbreviations", () => {
    /*
     * The two functions read the same string independently and BOTH had the gap. If they ever
     * disagree, one screen groups a plan differently from another for the same bundle.
     */
    expect(classifyCadence("XT300Wkly")).toBe("weekly");
    expect(classifyCadence("XD500Wkly")).toBe("weekly");
    expect(classifyCadence("XD1000Mthly")).toBe("monthly");
  });
});

describe("bucketing the whole catalogue", () => {
  it.each(PLANS)("$productId lands in $bucket", ({ validity, bucket }) => {
    expect(bucketForDays(parseValidityDays(validity))).toBe(bucket);
  });

  it("spreads across more than one bucket, so the grouping is doing something", () => {
    // If a change ever collapsed everything into `monthly` again, this is the assertion that
    // notices — the individual cases above could all be edited to match a broken implementation.
    const buckets = new Set(PLANS.map((p) => bucketForDays(parseValidityDays(p.validity))));
    expect(buckets.size).toBeGreaterThanOrEqual(3);
    expect(buckets.has("weekly")).toBe(true);
  });
});

describe("the bundle name, which is not always a size", () => {
  it("keeps a real size as the headline", () => {
    expect(splitBundleName("2.5GB").headline).toBe("2.5GB");
    expect(splitBundleName("75MB").headline).toBe("75MB");
  });

  it("passes a product code through unchanged rather than mangling it", () => {
    /*
     * "XT300" and "XD1000" are not sizes and there is nothing to extract. They must render as
     * themselves — a customer choosing between XtraTalk bundles sees the name on their bill.
     */
    expect(splitBundleName("XT300")).toEqual({ headline: "XT300", detail: null });
    expect(splitBundleName("XD1000")).toEqual({ headline: "XD1000", detail: null });
  });
});

describe("the response envelope we map from", () => {
  it("maps the four fields 9PSB documents, and no others", () => {
    /*
     * Source-level, against `psb-vas.ts`. The mapping is `productId`, `amount`, `dataBundle`,
     * `validity` — exactly the keys in the operator's sample. Pinned so a rename on either side is
     * a failing test rather than a catalogue of `undefined` plans.
     */
    const src = require("node:fs").readFileSync(
      require("node:path").join(__dirname, "..", "psb-vas.ts"),
      "utf8",
    ) as string;
    const at = src.indexOf("export async function getDataPlans");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 600);

    // The endpoint itself, and that it is a GET keyed on the phone number.
    expect(body).toContain("/vas/api/v1/topup/dataPlans?phone=");
    expect(body).toContain('vasRequest("GET"');
    for (const field of ["productId", "amount", "dataBundle", "validity"]) {
      expect(body, `getDataPlans must map ${field}`).toContain(field);
    }
    // `data` is the array in the envelope — not `plans`, not the root.
    expect(body).toContain("res?.data");
  });
});
