/**
 * Delivery targets for auto-renewing subscriptions.
 *
 * This function decides whether an unattended biller is allowed to spend a customer's money
 * on their behalf, and what it buys. Every `{ ok: false }` here is a charge that does NOT
 * happen, and every `{ ok: true }` is one that does — so the negatives matter at least as
 * much as the positives.
 *
 * The product-key formats are asserted literally against what the interactive bill routes
 * send. If they ever diverge, a subscription would reach the provider with a different
 * product identifier from a manual purchase of the same thing — resolving to the wrong
 * product, or to none, on a schedule, without anybody watching.
 */
import { describe, expect, it } from "vitest";
import { describeTarget, isSubscriptionBillerKind, resolveBillerTarget } from "../billerTarget";

const ok = (r: ReturnType<typeof resolveBillerTarget>) => {
  if (!r.ok) throw new Error(`expected ok, got: ${r.reason}`);
  return r.target;
};

describe("no target at all", () => {
  it("is refused rather than guessed", () => {
    /*
     * The most important negative. A subscription with no biller must never acquire one by
     * inference — a row named "MTN Airtime" is still just a string the customer typed, and
     * guessing from it would start sending money to a telco on that basis.
     */
    expect(resolveBillerTarget(null, {}).ok).toBe(false);
    expect(resolveBillerTarget(undefined, {}).ok).toBe(false);
    expect(resolveBillerTarget("", {}).ok).toBe(false);
    expect(resolveBillerTarget("rent", {}).ok).toBe(false);
    expect(resolveBillerTarget("MTN Airtime", {}).ok).toBe(false);
  });

  it("narrows the kind properly", () => {
    expect(isSubscriptionBillerKind("airtime")).toBe(true);
    expect(isSubscriptionBillerKind("data")).toBe(true);
    expect(isSubscriptionBillerKind("cable")).toBe(true);
    expect(isSubscriptionBillerKind("electricity")).toBe(true);
    expect(isSubscriptionBillerKind("vault")).toBe(false);
    expect(isSubscriptionBillerKind(null)).toBe(false);
    expect(isSubscriptionBillerKind(7)).toBe(false);
  });
});

describe("airtime", () => {
  it("produces the same product key the airtime route sends — the bare network", () => {
    const t = ok(resolveBillerTarget("airtime", { network: "MTN", phoneNumber: "08031234567" }));
    expect(t.productKey).toBe("MTN");
    expect(t.customerId).toBe("08031234567");
    // Airtime is not pre-validated with the provider; cable and electricity are.
    expect(t.needsValidation).toBe(false);
    expect(t.phoneNumber).toBe("08031234567");
  });

  it("normalises the network and strips formatting from the number", () => {
    const t = ok(resolveBillerTarget("airtime", { network: "mtn", phoneNumber: "0803 123 4567" }));
    expect(t.productKey).toBe("MTN");
    expect(t.customerId).toBe("08031234567");
  });

  it("refuses an incomplete phone number", () => {
    /*
     * Eleven digits or nothing. A ten-digit number would be accepted by the provider as some
     * OTHER subscriber's line, so a saved typo would top up a stranger's phone every month.
     */
    for (const phone of ["0803123456", "080312345678", "", "abc"]) {
      const r = resolveBillerTarget("airtime", { network: "MTN", phoneNumber: phone });
      expect(r.ok, `accepted ${JSON.stringify(phone)}`).toBe(false);
    }
  });

  it("refuses a missing network", () => {
    expect(resolveBillerTarget("airtime", { phoneNumber: "08031234567" }).ok).toBe(false);
  });
});

describe("data", () => {
  it("produces `network:planId`, as the data route does", () => {
    const t = ok(
      resolveBillerTarget("data", {
        network: "GLO",
        phoneNumber: "08051234567",
        planId: "glo-1.5gb-30",
      }),
    );
    expect(t.productKey).toBe("GLO:glo-1.5gb-30");
    expect(t.customerId).toBe("08051234567");
  });

  it("refuses a data subscription with no plan", () => {
    /*
     * The case that would otherwise debit for a bundle nobody chose. A data vend without a
     * plan id has no product — the provider cannot infer one from the amount.
     */
    const r = resolveBillerTarget("data", { network: "GLO", phoneNumber: "08051234567" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/plan/i);
  });
});

describe("cable", () => {
  it("produces `provider:bouquet` and asks for validation", () => {
    const t = ok(
      resolveBillerTarget("cable", {
        provider: "dstv",
        planName: "compact",
        smartcardNumber: "1234567890",
      }),
    );
    expect(t.productKey).toBe("dstv:compact");
    expect(t.customerId).toBe("1234567890");
    // A smartcard number has no checksum, so the provider confirms it before the vend.
    expect(t.needsValidation).toBe(true);
  });

  it("carries an itemId only when there is one", () => {
    const without = ok(
      resolveBillerTarget("cable", { provider: "gotv", planName: "max", smartcardNumber: "1234567890" }),
    );
    expect(without.itemId).toBeUndefined();

    const with_ = ok(
      resolveBillerTarget("cable", {
        provider: "gotv",
        planName: "max",
        smartcardNumber: "1234567890",
        itemId: "GOTV-MAX-1",
      }),
    );
    expect(with_.itemId).toBe("GOTV-MAX-1");
  });

  it("refuses each missing piece individually", () => {
    const base = { provider: "dstv", planName: "compact", smartcardNumber: "1234567890" };
    for (const missing of ["provider", "planName", "smartcardNumber"] as const) {
      const params = { ...base, [missing]: "" };
      expect(resolveBillerTarget("cable", params).ok, `accepted without ${missing}`).toBe(false);
    }
  });
});

describe("electricity", () => {
  it("produces `disco:meterType` and asks for validation", () => {
    const t = ok(
      resolveBillerTarget("electricity", {
        provider: "ikeja-electric",
        meterNumber: "04123456789",
        meterType: "prepaid",
      }),
    );
    expect(t.productKey).toBe("ikeja-electric:prepaid");
    expect(t.customerId).toBe("04123456789");
    expect(t.needsValidation).toBe(true);
  });

  it("insists on a real meter type", () => {
    /*
     * Prepaid and postpaid are different products at the provider, not a label. A missing or
     * invented type would vend against the wrong one — or fail every cycle.
     */
    for (const meterType of ["", "smart", "PREPAID_METER", null]) {
      const r = resolveBillerTarget("electricity", {
        provider: "ikeja-electric",
        meterNumber: "04123456789",
        meterType: meterType as string,
      });
      expect(r.ok, `accepted meterType ${JSON.stringify(meterType)}`).toBe(false);
    }
    // But case alone is fine.
    expect(resolveBillerTarget("electricity", {
      provider: "ikeja-electric",
      meterNumber: "04123456789",
      meterType: "PostPaid",
    }).ok).toBe(true);
  });
});

describe("it is total, because it runs unattended", () => {
  it("never throws on junk from a jsonb column", () => {
    /*
     * `billerParams` is jsonb read back untyped — it can be null, a bare string, an array, or
     * a shape written by an older build. An exception here would abort a batch of unrelated
     * subscriptions in the biller, so every input must produce a verdict instead.
     */
    const junk = [null, undefined, "", "a string", 42, [], [1, 2], { network: 5 }, { nested: { a: 1 } }];
    for (const kind of ["airtime", "data", "cable", "electricity", "nonsense", null]) {
      for (const params of junk) {
        expect(
          () => resolveBillerTarget(kind, params),
          `threw for ${kind} / ${JSON.stringify(params)}`,
        ).not.toThrow();
        expect(typeof resolveBillerTarget(kind, params).ok).toBe("boolean");
      }
    }
  });

  it("gives a reason a customer could act on, never a code", () => {
    /*
     * The reason lands on the billing attempt row and in the message explaining why a renewal
     * did not happen. "Invalid params" tells the customer nothing they can fix.
     */
    const r = resolveBillerTarget("data", { network: "MTN", phoneNumber: "08031234567" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason.length).toBeGreaterThan(15);
      expect(r.reason).toMatch(/[a-z]/);
      expect(r.reason).not.toMatch(/^[A-Z_]+$/);
    }
  });
});

describe("describeTarget", () => {
  it("says what the money bought, for the ledger note", () => {
    /*
     * Derived from the target rather than the subscription's free-text name, because the note
     * has to describe what actually happened to the money — the name is whatever was typed.
     */
    expect(describeTarget(ok(resolveBillerTarget("airtime", { network: "MTN", phoneNumber: "08031234567" })))).toBe(
      "MTN airtime for 08031234567",
    );
    expect(
      describeTarget(
        ok(resolveBillerTarget("data", { network: "GLO", phoneNumber: "08051234567", planId: "p1" })),
      ),
    ).toBe("GLO data for 08051234567");
    /*
     * ── CHANGED, deliberately: was "eko electricity for meter 0412345" ──────────────
     *
     * The meter number was rendered as one bare digit run, which is the form a customer cannot
     * check against the number printed on their meter. It is now grouped in fours and labelled.
     * Every digit is still present — grouped, not masked and not truncated.
     *
     * The brand is NOT re-cased: `eko` is text the provider record supplied, and the display
     * helper only re-cases a token it recovered from a slug, where the original casing had
     * already been thrown away by slugification.
     */
    expect(
      describeTarget(
        ok(resolveBillerTarget("electricity", {
          provider: "eko",
          meterNumber: "0412345",
          meterType: "prepaid",
        })),
      ),
    ).toBe("eko electricity · Meter 0412 345");
  });

  it("does not put the provider's raw slug in front of a customer", () => {
    /*
     * ── The reported cable defect ───────────────────────────────────────────────────
     *
     * `productKey` is `provider:planName` and `planName` is the provider's slug, so this note
     * used to read `dstv dstv-padi-n4-400 on 2488624255` — the brand twice, a machine slug, and
     * a fourteen-digit run. It lands in the refund note (`engine.ts`: "Refund: … auto-renew (…)
     * failed"), which is a sentence a customer reads when their money comes back.
     */
    const note = describeTarget(
      ok(resolveBillerTarget("cable", {
        provider: "dstv",
        planName: "dstv-padi-n4-400",
        smartcardNumber: "2488624255",
      })),
    );
    expect(note).toBe("DStv Padi · Smartcard 2488 6242 55");
    expect(note).not.toContain("dstv-padi-n4-400");
  });

  it("leaves the stored lookup keys completely untouched", () => {
    /*
     * The whole safety argument for the change above. `productKey`, `customerId` and `itemId` are
     * rebuilt from `billerParams` on EVERY renewal and drive 9PSB's resolveBillerId /
     * resolveBillsItemId and the VTpass serviceID:variation_code map. Cleaning is display-only:
     * if this assertion ever fails, renewals and vends are broken, not merely ugly.
     */
    const target = ok(resolveBillerTarget("cable", {
      provider: "dstv",
      planName: "dstv-padi-n4-400",
      smartcardNumber: "2488624255",
      itemId: "dstv-padi-n4-400",
    }));
    describeTarget(target);
    expect(target.productKey).toBe("dstv:dstv-padi-n4-400");
    expect(target.customerId).toBe("2488624255");
    expect(target.itemId).toBe("dstv-padi-n4-400");
  });
});
