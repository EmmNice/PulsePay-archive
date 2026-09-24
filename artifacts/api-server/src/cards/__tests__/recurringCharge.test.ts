import { describe, expect, it } from "vitest";
import { classifyRecurring } from "../recurringCharge";

describe("the provider's own category", () => {
  it("is trusted when it says subscription", () => {
    expect(classifyRecurring({ providerCategory: "subscription" })).toEqual({
      isRecurring: true,
      reason: "provider_category",
    });
  });

  it("matches the spellings acquirers actually send", () => {
    for (const value of [
      "SUBSCRIPTION",
      "recurring_payment",
      "Recurring Bill",
      "standing order",
      "instalment",
      "installment plan",
    ]) {
      expect(classifyRecurring({ providerCategory: value }).isRecurring, value).toBe(true);
    }
  });

  it("does not fire on an unrelated category", () => {
    for (const value of ["purchase", "withdrawal", "pos", "funding", "transfer"]) {
      expect(classifyRecurring({ providerCategory: value }).isRecurring, value).toBe(false);
    }
  });

  it("wins over the other signals, because it describes THIS charge", () => {
    const verdict = classifyRecurring({
      providerCategory: "subscription",
      mcc: "5411",
      merchantKey: "somecornershop",
    });
    expect(verdict.reason).toBe("provider_category");
  });
});

describe("the merchant category code", () => {
  it("recognises codes that are recurring by definition", () => {
    expect(classifyRecurring({ mcc: "4899" })).toEqual({ isRecurring: true, reason: "mcc" });
    expect(classifyRecurring({ mcc: "5968" })).toEqual({ isRecurring: true, reason: "mcc" });
  });

  it("deliberately EXCLUDES the digital-goods codes", () => {
    for (const mcc of ["5815", "5816", "5817", "5818"]) {
      expect(classifyRecurring({ mcc }).isRecurring, `mcc ${mcc}`).toBe(false);
    }
  });

  it("ignores an unknown or malformed code", () => {
    expect(classifyRecurring({ mcc: "5411" }).isRecurring).toBe(false);
    expect(classifyRecurring({ mcc: "" }).isRecurring).toBe(false);
    expect(classifyRecurring({ mcc: "not-a-code" }).isRecurring).toBe(false);
  });
});

describe("known merchants", () => {
  it("catches the big subscription brands", () => {
    for (const key of ["netflix", "spotify", "dstv", "showmax", "openai"]) {
      expect(classifyRecurring({ merchantKey: key }), key).toEqual({
        isRecurring: true,
        reason: "known_merchant",
      });
    }
  });

  it("matches on a prefix, because the same merchant arrives with suffixes", () => {
    for (const key of ["netflixcom", "netflixnigeria", "spotifyab", "googleplaystore"]) {
      expect(classifyRecurring({ merchantKey: key }).isRecurring, key).toBe(true);
    }
  });

  it("is insensitive to case and punctuation in the key", () => {
    expect(classifyRecurring({ merchantKey: "NETFLIX.COM" }).isRecurring).toBe(true);
    expect(classifyRecurring({ merchantKey: "Netflix-NG" }).isRecurring).toBe(true);
  });

  it("does not fire on an ordinary merchant", () => {
    for (const key of ["shoprite", "uber", "boltng", "jumia", "chickenrepublic"]) {
      expect(classifyRecurring({ merchantKey: key }).isRecurring, key).toBe(false);
    }
  });
});

describe("it errs toward NOT recurring", () => {
  it("returns false with nothing to go on", () => {
    expect(classifyRecurring({})).toEqual({ isRecurring: false, reason: null });
  });

  it("is total — no combination of null, undefined or junk throws", () => {
    const probes = [null, undefined, "", "   ", "???", 0 as unknown as string];
    for (const a of probes) {
      for (const b of probes) {
        expect(() =>
          classifyRecurring({ providerCategory: a as string, mcc: b as string, merchantKey: a as string }),
        ).not.toThrow();
      }
    }
  });

  it("always reports a reason when it says yes, and none when it says no", () => {
    const yes = classifyRecurring({ providerCategory: "subscription" });
    expect(yes.isRecurring).toBe(true);
    expect(yes.reason).not.toBeNull();

    const no = classifyRecurring({ merchantKey: "shoprite" });
    expect(no.isRecurring).toBe(false);
    expect(no.reason).toBeNull();
  });
});
