/**
 * Recurring-charge detection.
 *
 * This decides what appears in a customer's Subscriptions list, so both kinds of error are
 * visible to them: a missed subscription is something they are paying for and cannot see,
 * and a false positive invites them to hunt for a way to cancel something that was never
 * recurring. The tests pin the direction the module errs in, not just the happy path.
 */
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
    /*
     * The same concept arrives four ways. Matching the exact string "subscription" would
     * have caught one of them.
     */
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
    // MCC and merchant are properties of the merchant in general; the category is a
    // statement about the individual transaction, so it is checked first.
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
    // 5968 is literally "continuity / subscription merchant".
    expect(classifyRecurring({ mcc: "5968" })).toEqual({ isRecurring: true, reason: "mcc" });
  });

  it("deliberately EXCLUDES the digital-goods codes", () => {
    /*
     * The most important negative in this file. 5815–5818 cover subscriptions AND one-off
     * film rentals, in-app purchases and single game sales. Including them would mark every
     * ad-hoc app purchase as a monthly commitment — the false positive that would make the
     * Subscriptions list untrustworthy, and it would be the most common one.
     */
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
    /*
     * One merchant reaches us as several descriptors depending on the acquirer. An exact
     * match would treat these as different merchants and catch none of them.
     */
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
    /*
     * The default matters. A one-off purchase listed as a subscription sends the customer
     * looking for a cancel button for something that never recurred; a genuine subscription
     * merely not listed yet corrects itself on the next charge.
     */
    expect(classifyRecurring({})).toEqual({ isRecurring: false, reason: null });
  });

  it("is total — no combination of null, undefined or junk throws", () => {
    /*
     * This runs inside the card webhook. A classification that threw would abort the INSERT
     * and lose the record of a customer's money moving, which is a far worse outcome than a
     * charge being misfiled.
     */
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
    // An unauditable verdict is the thing `recurringReason` exists to prevent.
    const yes = classifyRecurring({ providerCategory: "subscription" });
    expect(yes.isRecurring).toBe(true);
    expect(yes.reason).not.toBeNull();

    const no = classifyRecurring({ merchantKey: "shoprite" });
    expect(no.isRecurring).toBe(false);
    expect(no.reason).toBeNull();
  });
});
