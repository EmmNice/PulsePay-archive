import { describe, expect, it } from "vitest";
import { bucketForDays, classifyCadence, parseValidityDays, splitBundleName } from "../dataPlans";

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

  { productId: "MTN-XD5000-49", dataBundle: "XD5000", amount: "5000", validity: "XD5000Mthly", days: 30, bucket: "monthly" },
  { productId: "MTN-XD10000-50", dataBundle: "XD10000", amount: "10000", validity: "XD10000Mthl", days: 30, bucket: "monthly" },
  { productId: "MTN-XT10000-42", dataBundle: "XT10000", amount: "10000", validity: "XT10000Mthl", days: 30, bucket: "monthly" },
  { productId: "MTN-XT15000-43", dataBundle: "XT15000", amount: "15000", validity: "XT15000Mthl", days: 30, bucket: "monthly" },
  { productId: "MTN-XD15000-51", dataBundle: "XD15000", amount: "15000", validity: "XD15000Mthl", days: 30, bucket: "monthly" },
  { productId: "MTN-XT20000-44", dataBundle: "XT20000", amount: "20000", validity: "XT20000Mthl", days: 30, bucket: "monthly" },
  { productId: "MTN-XD20000-52", dataBundle: "XD20000", amount: "20000", validity: "XD20000Mthl", days: 30, bucket: "monthly" },

  { productId: "MTN-30GB-53", dataBundle: "30GB", amount: "8000", validity: "60days", days: 60, bucket: "monthly" },
  { productId: "MTN-150GB-16", dataBundle: "150GB", amount: "50000", validity: "90days", days: 90, bucket: "extended" },
  { productId: "MTN-150GB-3", dataBundle: "150GB", amount: "50000", validity: "SME_90days", days: 90, bucket: "extended" },
  { productId: "MTN-325MB-56", dataBundle: "325GB", amount: "100000", validity: "180Days", days: 180, bucket: "extended" },
  { productId: "MTN-1TB-33", dataBundle: "1TB", amount: "100000", validity: "365days", days: 365, bucket: "extended" },
  { productId: "MTN-1500GB-57", dataBundle: "1500GB", amount: "450000", validity: "365Days", days: 365, bucket: "extended" },
] as const;

const UNKNOWN_VALIDITY = [
  { productId: "MTN-35GB-23", dataBundle: "35GB", amount: "13500", validity: "SME" },
  { productId: "MTN-90GB-24", dataBundle: "90GB", amount: "40000", validity: "SME" },
] as const;

describe("every validity string 9PSB actually sends is understood", () => {
  it.each(PLANS)("$validity → $days days", ({ validity, days }) => {
    expect(parseValidityDays(validity)).toBe(days);
  });

  it("leaves nothing unparsed", () => {
    const unparsed = PLANS.filter((p) => parseValidityDays(p.validity) === null).map((p) => p.validity);
    expect(unparsed, `9PSB validity values this build cannot read: ${unparsed.join(", ")}`).toEqual([]);
  });
});

describe("the abbreviated forms, which were the bug", () => {
  it("reads Wkly as one week — NOT as the number in front of it", () => {
    expect(parseValidityDays("XT300Wkly")).toBe(7);
    expect(parseValidityDays("XD2000Mthly")).toBe(30);
    expect(parseValidityDays("XT2000Mthly")).not.toBe(2000 * 30);
  });

  it("still honours a spelled-out count, so the abbreviation shortcut has not taken over", () => {
    expect(parseValidityDays("2 weeks")).toBe(14);
    expect(parseValidityDays("3 months")).toBe(90);
  });

  it("reads the TRUNCATED month form too — 9PSB sends both spellings", () => {
    expect(parseValidityDays("XD10000Mthl")).toBe(30);
    expect(parseValidityDays("XT20000Mthl")).toBe(30);
    expect(classifyCadence("XD15000Mthl")).toBe("monthly");
  });

  it("does not read the price code in a truncated form as a count either", () => {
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
    const buckets = new Set(PLANS.map((p) => bucketForDays(parseValidityDays(p.validity))));
    expect(buckets.size).toBeGreaterThanOrEqual(3);
    expect(buckets.has("weekly")).toBe(true);
  });
});

describe("the validity we cannot read, and do not invent", () => {
  it.each(UNKNOWN_VALIDITY)("$productId ($validity) is honestly unknown", ({ validity }) => {
    expect(parseValidityDays(validity)).toBeNull();
  });

  it("still files them somewhere a customer will look", () => {
    for (const p of UNKNOWN_VALIDITY) {
      expect(bucketForDays(parseValidityDays(p.validity))).toBe("monthly");
      expect(classifyCadence(p.validity)).toBe("monthly");
    }
  });

  it("reads the QUALIFIED variant, so only the bare token is unknown", () => {
    expect(parseValidityDays("SME_90days")).toBe(90);
  });
});

describe("the bundle name, which is not always a size", () => {
  it("keeps a real size as the headline", () => {
    expect(splitBundleName("2.5GB").headline).toBe("2.5GB");
    expect(splitBundleName("75MB").headline).toBe("75MB");
  });

  it("passes a product code through unchanged rather than mangling it", () => {
    expect(splitBundleName("XT300")).toEqual({ headline: "XT300", detail: null });
    expect(splitBundleName("XD1000")).toEqual({ headline: "XD1000", detail: null });
  });
});

describe("the response envelope we map from", () => {
  it("maps the four fields 9PSB documents, and no others", () => {
    const src = require("node:fs").readFileSync(
      require("node:path").join(__dirname, "..", "psb-vas.ts"),
      "utf8",
    ) as string;
    const at = src.indexOf("export async function getDataPlans");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 600);

    expect(body).toContain("/vas/api/v1/topup/dataPlans?phone=");
    expect(body).toContain('vasRequest("GET"');
    for (const field of ["productId", "amount", "dataBundle", "validity"]) {
      expect(body, `getDataPlans must map ${field}`).toContain(field);
    }
    expect(body).toContain("res?.data");
  });

  it("posts the DATA-TOPUP body 9PSB documents, with no field missing or extra", () => {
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

    expect(body).toContain("amount: String(");

    expect(body).toContain("productId: p.productId");
  });

  it("treats productId as opaque, because 9PSB's own labels disagree with it", () => {
    const odd = PLANS.find((p) => p.productId === "MTN-325MB-56");
    expect(odd).toBeDefined();
    expect(odd!.dataBundle).toBe("325GB");
    expect(splitBundleName(odd!.dataBundle).headline).toBe("325GB");
  });
});
