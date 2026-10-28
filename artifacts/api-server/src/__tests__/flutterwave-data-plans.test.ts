import { describe, expect, it } from "vitest";

import { itemToPlan } from "../billers/flutterwaveDataPlans";
import { flutterwavePlanPair, isFlutterwaveTaggedPlanId } from "../billers/flutterwavePlanTag";

describe("Flutterwave data bundles", () => {
  it("turns a bill-categories item into a tagged plan", () => {
    const plan = itemToPlan({ biller_code: "BIL104", item_code: "MD106", biller_name: "MTN 750 MB", amount: 500 });
    expect(plan).toMatchObject({ planId: "flw:BIL104:MD106", price: 500, size: "750 MB", headline: "750MB" });
  });

  it("reads validity when the name carries it", () => {
    const plan = itemToPlan({ biller_code: "BIL106", item_code: "D45", biller_name: "AIRTEL 1.5 GB 30 days", amount: 1000 });
    expect(plan).toMatchObject({ validity: "30 days", days: 30, bucket: "monthly" });
  });

  it("rejects items without a price or codes", () => {
    expect(itemToPlan({ biller_code: "BIL104", item_code: "MD1", amount: 0 })).toBeNull();
    expect(itemToPlan({ item_code: "MD1", amount: 100 })).toBeNull();
  });

  it("round-trips the tag", () => {
    expect(isFlutterwaveTaggedPlanId("flw:BIL104:MD106")).toBe(true);
    expect(isFlutterwaveTaggedPlanId("MD106")).toBe(false);
    expect(flutterwavePlanPair("flw:BIL104:MD106")).toEqual({ billerCode: "BIL104", itemCode: "MD106" });
    expect(flutterwavePlanPair("flw:BIL104")).toBeNull();
    expect(flutterwavePlanPair("vtp:mtn-10mb")).toBeNull();
  });
});
