import { describe, expect, it } from "vitest";
import { describeTarget, isSubscriptionBillerKind, resolveBillerTarget } from "../billerTarget";

const ok = (r: ReturnType<typeof resolveBillerTarget>) => {
  if (!r.ok) throw new Error(`expected ok, got: ${r.reason}`);
  return r.target;
};

describe("no target at all", () => {
  it("is refused rather than guessed", () => {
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
    expect(t.needsValidation).toBe(false);
    expect(t.phoneNumber).toBe("08031234567");
  });

  it("normalises the network and strips formatting from the number", () => {
    const t = ok(resolveBillerTarget("airtime", { network: "mtn", phoneNumber: "0803 123 4567" }));
    expect(t.productKey).toBe("MTN");
    expect(t.customerId).toBe("08031234567");
  });

  it("refuses an incomplete phone number", () => {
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
    for (const meterType of ["", "smart", "PREPAID_METER", null]) {
      const r = resolveBillerTarget("electricity", {
        provider: "ikeja-electric",
        meterNumber: "04123456789",
        meterType: meterType as string,
      });
      expect(r.ok, `accepted meterType ${JSON.stringify(meterType)}`).toBe(false);
    }
    expect(resolveBillerTarget("electricity", {
      provider: "ikeja-electric",
      meterNumber: "04123456789",
      meterType: "PostPaid",
    }).ok).toBe(true);
  });
});

describe("it is total, because it runs unattended", () => {
  it("never throws on junk from a jsonb column", () => {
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
    expect(describeTarget(ok(resolveBillerTarget("airtime", { network: "MTN", phoneNumber: "08031234567" })))).toBe(
      "MTN airtime for 08031234567",
    );
    expect(
      describeTarget(
        ok(resolveBillerTarget("data", { network: "GLO", phoneNumber: "08051234567", planId: "p1" })),
      ),
    ).toBe("GLO data for 08051234567");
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
