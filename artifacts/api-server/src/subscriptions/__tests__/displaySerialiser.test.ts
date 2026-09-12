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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  subscriptionChargeFields,
  subscriptionDisplayFields,
  subscriptionDisplayTarget,
  subscriptionFeeBillerId,
  subscriptionFeeKind,
  withSubscriptionDisplay,
  withSubscriptionDisplayAndCharge,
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


/* ── The charge breakdown ─────────────────────────────────────────────────────── */

/**
 * The reported figures, as a fixture.
 *
 * The subscription card showed ₦4,400.00 and the billing history under it showed ₦4,600.00. Both
 * were real: ₦4,400 is the stored PACKAGE price and ₦4,600 is what was debited — the package plus
 * the ₦200 `vas_convenience_fees` convenience fee. Neither number was labelled, which is the whole
 * of the defect. The fix is to name each figure, NOT to make them equal.
 */
const REPORTED = { ...CABLE, amount: "4400.00" };

describe("subscriptionChargeFields", () => {
  it("states the fee and the fee-inclusive total for the reported case", () => {
    expect(subscriptionChargeFields(REPORTED, 200)).toEqual({
      displayConvenienceFee: "200.00",
      displayExpectedTotal: "4600.00",
    });
  });

  it("does not alter, replace or restate the stored package price", () => {
    /*
     * The point of the whole approach. The two numbers stay two numbers — the customer is told
     * which is which rather than being shown one figure that is wrong in one of two directions.
     */
    const fields = subscriptionChargeFields(REPORTED, 200) as Record<string, unknown>;
    expect("amount" in fields).toBe(false);
    expect(Object.values(fields)).not.toContain("4400.00");
  });

  it("adds nothing when the fee is zero", () => {
    /*
     * Omitted rather than sent as "0.00", so a client can tell "no fee" from "a fee of nothing"
     * without a comparison — and so it renders one unqualified figure with no empty caption under
     * it, which is the common case.
     */
    expect(subscriptionChargeFields(REPORTED, 0)).toEqual({});
  });

  it("adds nothing for a kind that cannot carry a convenience fee", () => {
    // Airtime and data carry a discount, never a fee. Mirrors `feeKindFor` in pricing.ts.
    for (const billerKind of ["airtime", "data", null, undefined, "rent"]) {
      expect(
        subscriptionChargeFields({ ...REPORTED, billerKind } as any, 200),
        String(billerKind),
      ).toEqual({});
    }
  });

  it("adds nothing when the stored amount is not a usable price", () => {
    /*
     * A corrupt amount is refused by the engine (`BILLING_OUTCOME.INVALID_AMOUNT`), so inventing a
     * total from it would put a figure on screen for a charge that will never be made.
     */
    for (const amount of [null, undefined, "", "abc", "NaN", "0", "-100", 0, -1]) {
      expect(subscriptionChargeFields({ ...REPORTED, amount } as any, 200), String(amount)).toEqual(
        {},
      );
    }
  });

  it("adds nothing for a fee that is not a finite positive number", () => {
    for (const fee of [NaN, Infinity, -200, null, undefined]) {
      expect(subscriptionChargeFields(REPORTED, fee as any), String(fee)).toEqual({});
    }
  });

  it("rounds through kobo, so no total carries a fractional kobo", () => {
    expect(subscriptionChargeFields({ ...REPORTED, amount: "4400.005" }, 200.004)).toEqual({
      displayConvenienceFee: "200.00",
      displayExpectedTotal: "4600.01",
    });
  });

  it("names the fields so neither can be read as the stored amount", () => {
    /*
     * Deliberate, and asserted rather than trusted: a field called `total` or `amount` sitting
     * beside `amount` is exactly the kind of thing that gets rendered instead of it by mistake.
     */
    const keys = Object.keys(subscriptionChargeFields(REPORTED, 200));
    expect(keys).toEqual(["displayConvenienceFee", "displayExpectedTotal"]);
    for (const key of keys) expect(key.startsWith("display")).toBe(true);
  });
});

describe("which biller the fee is looked up for", () => {
  it("is the same id the engine charges by, so the estimate matches the charge", () => {
    /*
     * `priceRecurringCharge` uses `billerIdOf(target.productKey)`, and `productKey` is
     * `${provider}:${...}` for both fee-carrying kinds. So the id is `billerParams.provider` —
     * anything else here would quote a customer a different number from the one they are debited.
     */
    expect(subscriptionFeeBillerId(REPORTED)).toBe("dstv");
    expect(subscriptionFeeBillerId(ELECTRICITY)).toBe("Ikeja");
  });

  it("survives a jsonb column containing anything", () => {
    for (const billerParams of [null, undefined, "a string", 7, [], { provider: null }]) {
      expect(() => subscriptionFeeBillerId({ billerKind: "cable", billerParams })).not.toThrow();
      expect(subscriptionFeeBillerId({ billerKind: "cable", billerParams })).toBe("");
    }
  });

  it("maps only the two kinds that carry a fee", () => {
    expect(subscriptionFeeKind(REPORTED)).toBe("cable");
    expect(subscriptionFeeKind(ELECTRICITY)).toBe("electricity");
    expect(subscriptionFeeKind({ billerKind: "airtime" })).toBeNull();
    expect(subscriptionFeeKind({ billerKind: null })).toBeNull();
  });
});

describe("withSubscriptionDisplayAndCharge", () => {
  it("attaches the breakdown alongside the display fields, leaving the row intact", async () => {
    const [out] = (await withSubscriptionDisplayAndCharge([REPORTED], async () => 200)) as any[];
    // The load-bearing half, again: every stored value is echoed back byte-identical.
    expect(out.amount).toBe("4400.00");
    expect(out.name).toBe("DStv DStv Padi");
    expect(out.billerParams.planName).toBe("dstv-padi-n4-400");
    expect(out.billerParams.itemId).toBe("dstv-padi-n4-400");
    // ...and both sets of added fields sit alongside it.
    expect(out.displayTitle).toBe("DStv Padi");
    expect(out.displayTarget).toBe("DStv Padi · Smartcard 2488 6242 55");
    expect(out.displayConvenienceFee).toBe("200.00");
    expect(out.displayExpectedTotal).toBe("4600.00");
  });

  it("looks a fee up once per biller, not once per row", async () => {
    // `computeUtilityConvenienceFee` reads two controls per call; six DStv rows must not cost twelve.
    const asked: string[] = [];
    await withSubscriptionDisplayAndCharge(
      [REPORTED, { ...REPORTED, id: 8 }, { ...REPORTED, id: 9 }, ELECTRICITY],
      async (kind, billerId) => {
        asked.push(`${kind}:${billerId}`);
        return 200;
      },
    );
    expect(asked).toEqual(["cable:dstv", "electricity:Ikeja"]);
  });

  it("asks for no fee at all for a row that cannot carry one", async () => {
    const asked: string[] = [];
    await withSubscriptionDisplayAndCharge([{ name: "Rent", billerKind: null }], async (k, b) => {
      asked.push(`${k}:${b}`);
      return 200;
    });
    expect(asked).toEqual([]);
  });

  it("serves the row without a breakdown when the fee lookup fails", async () => {
    /*
     * This is the only screen on which a customer can STOP a recurring charge. An unreadable
     * control table must degrade to what an older server sent — which both clients already fall
     * back to — rather than 500 the page and leave a standing instruction unstoppable.
     */
    const [out] = (await withSubscriptionDisplayAndCharge([REPORTED], async () => {
      throw new Error("bank_controls unreachable");
    })) as any[];
    expect(out.amount).toBe("4400.00");
    expect(out.displayTitle).toBe("DStv Padi");
    expect("displayExpectedTotal" in out).toBe(false);
  });

  it("tolerates a lookup returning nonsense", async () => {
    for (const fee of [NaN, -1, null, undefined, "lots"]) {
      const [out] = (await withSubscriptionDisplayAndCharge(
        [REPORTED],
        async () => fee as any,
      )) as any[];
      expect("displayExpectedTotal" in out, String(fee)).toBe(false);
    }
  });

  it("handles an empty page, and hostile rows", async () => {
    expect(await withSubscriptionDisplayAndCharge([], async () => 200)).toEqual([]);
    const hostile = [
      {},
      { name: null, billerKind: "cable", billerParams: "nonsense", amount: "abc" },
      { name: 42 as any, billerKind: 7 as any, billerParams: [], amount: null },
    ];
    await expect(withSubscriptionDisplayAndCharge(hostile, async () => 200)).resolves.toHaveLength(
      3,
    );
  });
});

describe("the route does not turn a list request into a billing decision", () => {
  /*
   * Read as source text because importing `routes.ts` would stand a whole server up. What is being
   * asserted is a restraint, and restraints do not show up in behaviour until the day they are
   * broken: this handler serves the screen a customer opens to CANCEL something, so it must not make
   * provider catalogue calls, and it must not decide anything about a charge.
   */
  const handler = (() => {
    const src = readFileSync(join(import.meta.dirname, "..", "..", "routes", "routes.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    const at = src.indexOf("api.subscriptions.list.path");
    expect(at).toBeGreaterThan(-1);
    return src.slice(at, src.indexOf("\n  });", at));
  })();

  it("computes the fee with the fee engine", () => {
    expect(handler).toContain("withSubscriptionDisplayAndCharge(subs, computeUtilityConvenienceFee)");
  });

  it("never re-prices from the live catalogue", () => {
    // `livePriceFor` makes provider requests. On a list endpoint that is a customer's screen
    // waiting on a third party, for a figure that is only ever an estimate.
    expect(handler).not.toContain("livePriceFor");
    expect(handler).not.toContain("priceRecurringCharge");
  });

  it("never runs the mandate check", () => {
    // Whether a charge is permitted is decided at billing time, by the engine, with the ceiling in
    // hand. Deciding it here would be a second authority on the same question.
    expect(handler).not.toContain("checkMandate");
  });
});
