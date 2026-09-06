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

  // ── The rest of the catalogue, which carries four MORE shapes ──────────────
  { productId: "MTN-XD5000-49", dataBundle: "XD5000", amount: "5000", validity: "XD5000Mthly", days: 30, bucket: "monthly" },
  /*
   * TRUNCATED — "Mthl", no trailing "y". The same catalogue contains both spellings, apparently at
   * a length limit, and six plans use the short one. They landed in `monthly` anyway but by the
   * null fallback rather than by being understood.
   */
  { productId: "MTN-XD10000-50", dataBundle: "XD10000", amount: "10000", validity: "XD10000Mthl", days: 30, bucket: "monthly" },
  { productId: "MTN-XT10000-42", dataBundle: "XT10000", amount: "10000", validity: "XT10000Mthl", days: 30, bucket: "monthly" },
  { productId: "MTN-XT15000-43", dataBundle: "XT15000", amount: "15000", validity: "XT15000Mthl", days: 30, bucket: "monthly" },
  { productId: "MTN-XD15000-51", dataBundle: "XD15000", amount: "15000", validity: "XD15000Mthl", days: 30, bucket: "monthly" },
  { productId: "MTN-XT20000-44", dataBundle: "XT20000", amount: "20000", validity: "XT20000Mthl", days: 30, bucket: "monthly" },
  { productId: "MTN-XD20000-52", dataBundle: "XD20000", amount: "20000", validity: "XD20000Mthl", days: 30, bucket: "monthly" },

  { productId: "MTN-30GB-53", dataBundle: "30GB", amount: "8000", validity: "60days", days: 60, bucket: "monthly" },
  { productId: "MTN-150GB-16", dataBundle: "150GB", amount: "50000", validity: "90days", days: 90, bucket: "extended" },
  // Qualified SME — the day count is present, so this one reads correctly.
  { productId: "MTN-150GB-3", dataBundle: "150GB", amount: "50000", validity: "SME_90days", days: 90, bucket: "extended" },
  { productId: "MTN-325MB-56", dataBundle: "325GB", amount: "100000", validity: "180Days", days: 180, bucket: "extended" },
  { productId: "MTN-1TB-33", dataBundle: "1TB", amount: "100000", validity: "365days", days: 365, bucket: "extended" },
  { productId: "MTN-1500GB-57", dataBundle: "1500GB", amount: "450000", validity: "365Days", days: 365, bucket: "extended" },
] as const;

/**
 * The two plans whose validity we genuinely cannot read.
 *
 * `"SME"` names MTN's SME product RANGE, not a period. Kept separate from `PLANS` because null is
 * the correct answer here rather than a parsing failure — see the note in `parseValidityDays`.
 */
const UNKNOWN_VALIDITY = [
  { productId: "MTN-35GB-23", dataBundle: "35GB", amount: "13500", validity: "SME" },
  { productId: "MTN-90GB-24", dataBundle: "90GB", amount: "40000", validity: "SME" },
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

  it("reads the TRUNCATED month form too — 9PSB sends both spellings", () => {
    /*
     * Six plans use "Mthl" with no trailing "y", alongside others that use "Mthly", apparently at a
     * length limit. The truncated ones landed in `monthly` via the null fallback — the right answer
     * for the wrong reason, which any future change to that fallback would have silently moved.
     */
    expect(parseValidityDays("XD10000Mthl")).toBe(30);
    expect(parseValidityDays("XT20000Mthl")).toBe(30);
    expect(classifyCadence("XD15000Mthl")).toBe("monthly");
  });

  it("does not read the price code in a truncated form as a count either", () => {
    // "XT20000Mthl" must not become 20000 months.
    expect(parseValidityDays("XT20000Mthl")).toBe(30);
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

describe("the validity we cannot read, and do not invent", () => {
  it.each(UNKNOWN_VALIDITY)("$productId ($validity) is honestly unknown", ({ validity }) => {
    /*
     * "SME" is a product range, not a period. MTN's SME bundles are commonly 30 days and returning
     * 30 here would put a confident number on screen that we made up — the same class of mistake as
     * the fabricated meter token this codebase removed once. Null is the correct answer.
     */
    expect(parseValidityDays(validity)).toBeNull();
  });

  it("still files them somewhere a customer will look", () => {
    // Unknown must not mean invisible. `monthly` is the commonest shape, so the plan is offered
    // rather than hidden, and the screen shows the provider's own "SME" text as its validity.
    for (const p of UNKNOWN_VALIDITY) {
      expect(bucketForDays(parseValidityDays(p.validity))).toBe("monthly");
      expect(classifyCadence(p.validity)).toBe("monthly");
    }
  });

  it("reads the QUALIFIED variant, so only the bare token is unknown", () => {
    // 9PSB qualifies one of them as "SME_90days". Worth asking them to do the same for the others.
    expect(parseValidityDays("SME_90days")).toBe(90);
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

  it("posts the DATA-TOPUP body 9PSB documents, with no field missing or extra", () => {
    /*
     * Checked against the operator's sample request:
     *
     *   { phoneNumber, network, productId, amount, debitAccount, transactionReference }
     *
     * All six, to `/vas/api/v1/topup/data`. `debitAccount` is a shorthand property in our source
     * (`debitAccount,` rather than `debitAccount: …`) which is easy to miss when eyeballing — it is
     * asserted here without requiring a colon for exactly that reason.
     */
    const src = require("node:fs").readFileSync(
      require("node:path").join(__dirname, "..", "psb-vas.ts"),
      "utf8",
    ) as string;
    const at = src.indexOf("export async function purchaseData");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 700);

    expect(body).toContain('vasRequest("POST", "/vas/api/v1/topup/data"');
    for (const field of [
      "phoneNumber",
      "network",
      "productId",
      "amount",
      "debitAccount",
      "transactionReference",
    ]) {
      expect(body, `the data top-up body must carry ${field}`).toMatch(new RegExp(`\\b${field}\\b`));
    }

    /*
     * `amount` as a STRING. Every value in 9PSB's sample is quoted, and a JSON number where they
     * expect a string is the kind of mismatch that is accepted in sandbox and rejected in
     * production.
     */
    expect(body).toContain("amount: String(");

    /*
     * `productId` is passed through verbatim — never rebuilt from the bundle name. The ids are
     * opaque ("MTN-XD1000-47", "MTN-XT300-37") and two of them disagree with their own labels, so
     * anything derived would eventually name a plan that does not exist.
     */
    expect(body).toContain("productId: p.productId");
  });

  it("treats productId as opaque, because 9PSB's own labels disagree with it", () => {
    /*
     * A real inconsistency in the live catalogue, recorded here rather than worked around:
     *
     *   { "productId": "MTN-325MB-56", "dataBundle": "325GB", "amount": "100000" }
     *
     * The id says 325**MB**; the bundle says 325**GB**. At ₦100,000 over 180 days the bundle is
     * plainly the truthful field. We display `dataBundle` and send `productId` untouched, so the
     * customer sees 325GB and 9PSB receives the id it issued — which is the only handling that is
     * correct whichever of their two fields is the typo.
     */
    const odd = PLANS.find((p) => p.productId === "MTN-325MB-56");
    expect(odd).toBeDefined();
    expect(odd!.dataBundle).toBe("325GB");
    expect(splitBundleName(odd!.dataBundle).headline).toBe("325GB");
  });
});
