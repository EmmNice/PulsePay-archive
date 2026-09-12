/**
 * The read-time display fields on `GET /api/subscriptions`.
 *
 * The invariant that matters most here is the LAST one: the raw row survives. `name`,
 * `billerParams.planName`, `itemId` — every stored value is echoed back byte-identical, because
 * `billerTarget.resolveBillerTarget` rebuilds `productKey` from `provider:planName` on every
 * renewal and that key is what 9PSB and VTpass resolve a product from. These fields exist to be
 * rendered, and for no other purpose.
 */
import { describe, expect, it } from "vitest";
import {
  subscriptionDisplayFields,
  subscriptionDisplayTarget,
  withSubscriptionDisplay,
} from "../displaySerialiser";

const CABLE = {
  id: 7,
  name: "DStv DStv Padi",
  billerKind: "cable",
  billerParams: {
    provider: "dstv",
    planName: "dstv-padi-n4-400",
    smartcardNumber: "2488624255",
    itemId: "dstv-padi-n4-400",
  },
};

const ELECTRICITY = {
  id: 8,
  name: "Ikeja Electric",
  billerKind: "electricity",
  billerParams: { provider: "Ikeja", meterNumber: "0121567890", meterType: "prepaid" },
};

describe("subscriptionDisplayTarget", () => {
  it("describes a cable renewal without the slug or a bare smartcard", () => {
    const line = subscriptionDisplayTarget(CABLE);
    expect(line).toBe("DStv Padi · Smartcard 2488 6242 55");
    expect(line).not.toContain("dstv-padi-n4-400");
  });

  it("describes an electricity renewal with a readable meter", () => {
    expect(subscriptionDisplayTarget(ELECTRICITY)).toBe(
      "Ikeja electricity (prepaid) · Meter 0121 5678 90",
    );
  });

  it("still describes the withdrawn airtime and data kinds", () => {
    /*
     * Creation of these was withdrawn, but existing rows must stay readable — the subscriptions
     * screen is the only place a customer can cancel one, and an unrecognisable recurring charge
     * is far worse than one that is merely no longer offered.
     */
    expect(
      subscriptionDisplayTarget({
        billerKind: "airtime",
        billerParams: { network: "MTN", phoneNumber: "08031234567" },
      }),
    ).toBe("MTN airtime · Phone 0803 1234 567");
  });

  it("says nothing at all for a subscription with no biller", () => {
    // "Rent" is a standing commitment the customer tracks, not a bill PulsePay pays.
    expect(subscriptionDisplayTarget({ name: "Rent", billerKind: null })).toBe("");
    expect(subscriptionDisplayTarget({ name: "Rent" })).toBe("");
    expect(subscriptionDisplayTarget({ billerKind: "cable", billerParams: null })).toBe("");
  });

  it("is total: a jsonb column can contain anything", () => {
    for (const params of [null, undefined, "a string", 7, [], { provider: null }]) {
      expect(() => subscriptionDisplayTarget({ billerKind: "cable", billerParams: params })).not.toThrow();
      expect(subscriptionDisplayTarget({ billerKind: "cable", billerParams: params })).not.toContain(
        "undefined",
      );
    }
  });

  it("describes a partial target with whichever half it has", () => {
    expect(
      subscriptionDisplayTarget({ billerKind: "cable", billerParams: { smartcardNumber: "2488624255" } }),
    ).toBe("Smartcard 2488 6242 55");
    expect(
      subscriptionDisplayTarget({ billerKind: "cable", billerParams: { provider: "dstv", planName: "dstv-padi" } }),
    ).toBe("DStv Padi");
  });
});

describe("subscriptionDisplayFields", () => {
  it("adds a cleaned title when the stored name needs cleaning", () => {
    expect(subscriptionDisplayFields(CABLE).displayTitle).toBe("DStv Padi");
  });

  it("omits displayTitle entirely when the name is already clean", () => {
    /*
     * Not "sets it equal to name" — omitted, so the payload does not carry a duplicate string for
     * every row. A client reads `displayTitle ?? name`.
     */
    const fields = subscriptionDisplayFields(ELECTRICITY);
    expect("displayTitle" in fields).toBe(false);
    expect(fields.displayTarget).toBeTruthy();
  });

  it("adds nothing at all to a row with a clean name and no biller", () => {
    expect(subscriptionDisplayFields({ name: "Rent", billerKind: null })).toEqual({});
  });
});

describe("withSubscriptionDisplay", () => {
  it("is additive — the raw row survives byte-identically", () => {
    /*
     * The load-bearing assertion. `planName` and `itemId` are rebuilt into `productKey` on every
     * renewal and drive resolveBillerId / resolveBillsItemId and the VTpass
     * serviceID:variation_code map. If this fails, renewals and vends are broken.
     */
    const [out] = withSubscriptionDisplay([CABLE]) as any[];
    expect(out.name).toBe("DStv DStv Padi");
    expect(out.billerParams.planName).toBe("dstv-padi-n4-400");
    expect(out.billerParams.itemId).toBe("dstv-padi-n4-400");
    expect(out.billerParams.smartcardNumber).toBe("2488624255");
    expect(out.billerKind).toBe("cable");
    expect(out.id).toBe(7);
    // ...and the display fields sit alongside.
    expect(out.displayTitle).toBe("DStv Padi");
    expect(out.displayTarget).toBe("DStv Padi · Smartcard 2488 6242 55");
  });

  it("returns the identical object reference when there is nothing to add", () => {
    const row = { id: 1, name: "Rent", billerKind: null };
    const [out] = withSubscriptionDisplay([row]);
    expect(out).toBe(row);
  });

  it("handles an empty page", () => {
    expect(withSubscriptionDisplay([])).toEqual([]);
  });

  it("never throws, whatever the rows contain", () => {
    const hostile = [
      {},
      { name: null, billerKind: "cable", billerParams: "nonsense" },
      { name: 42 as any, billerKind: 7 as any, billerParams: [] },
    ];
    expect(() => withSubscriptionDisplay(hostile)).not.toThrow();
    expect(withSubscriptionDisplay(hostile)).toHaveLength(3);
  });
});
