/**
 * The read-time title cleaner.
 *
 * Two properties are being pinned here, and the second matters more than the first:
 *
 *   1. the reported titles come out clean;
 *   2. everything else comes out UNCHANGED.
 *
 * (2) is the one that keeps this safe to run on every transaction read. A cleaner that improves
 * six known strings and quietly mangles a seventh is worse than no cleaner, because the mangling
 * lands on a receipt and there is no stored copy of what it used to say on the screen.
 *
 * Nothing here asserts anything about `planName`, `itemId` or `productKey`. Those are load-bearing
 * lookup keys rebuilt on every renewal (see `subscriptions/billerTarget.ts`) and this module is
 * forbidden from being used on them at all — `slugifyPlanName` remains the only thing that
 * produces them.
 */
import { describe, expect, it } from "vitest";
import {
  formatCustomerIdentifier,
  groupIdentifierDigits,
  productLine,
  sanitizeProductTitle,
} from "../productTitle";

describe("sanitizeProductTitle: a duplicated brand prefix", () => {
  it("collapses the same brand repeated adjacently", () => {
    expect(sanitizeProductTitle("DStv DStv Padi")).toBe("DStv Padi");
  });

  it("collapses it case-insensitively, keeping the label's own casing", () => {
    /*
     * The LATER token wins. The first is the prefix a write path bolted on; the second is part
     * of the provider's actual label, so its casing is the one the customer sees on their bill.
     */
    expect(sanitizeProductTitle("GOTV GOtv Jinja")).toBe("GOtv Jinja");
    expect(sanitizeProductTitle("dstv DStv Compact Plus")).toBe("DStv Compact Plus");
  });

  it("collapses a triple", () => {
    expect(sanitizeProductTitle("DStv DSTV dstv Padi")).toBe("dstv Padi");
  });

  it("leaves a SINGLE leading brand completely alone", () => {
    /*
     * The bug being avoided: "strip the brand" instead of "strip the duplicate". A bouquet name
     * with no brand on it is not identifiable on a statement.
     */
    expect(sanitizeProductTitle("DStv Padi")).toBe("DStv Padi");
    expect(sanitizeProductTitle("GOtv Jinja")).toBe("GOtv Jinja");
    expect(sanitizeProductTitle("Ikeja Electric")).toBe("Ikeja Electric");
  });

  it("does not collapse two different tokens that merely look similar", () => {
    expect(sanitizeProductTitle("DStv Showmax Bundle")).toBe("DStv Showmax Bundle");
    expect(sanitizeProductTitle("Eko Electricity Distribution")).toBe(
      "Eko Electricity Distribution",
    );
  });

  it("does not collapse a repeat that is not adjacent", () => {
    expect(sanitizeProductTitle("DStv Padi DStv")).toBe("DStv Padi DStv");
  });
});

describe("sanitizeProductTitle: a raw slug in prose", () => {
  it("turns the reported cable title into a human one", () => {
    expect(sanitizeProductTitle("DSTV (dstv-padi-n4-400) for IUC: 2488624255")).toBe("DStv Padi");
  });

  it("handles the bare `provider planName` form the productKey rebuilds into", () => {
    // `productKey` is `dstv:dstv-padi-n4-400`; describeTarget renders it with the colon replaced.
    expect(sanitizeProductTitle("dstv dstv-padi-n4-400")).toBe("DStv Padi");
  });

  it("strips the price-ish tail but keeps the product name", () => {
    expect(sanitizeProductTitle("startimes-nova-900")).toBe("StarTimes Nova");
    expect(sanitizeProductTitle("gotv-jinja-n2-700")).toBe("GOtv Jinja");
  });

  it("keeps a trailing segment that is not price-ish", () => {
    expect(sanitizeProductTitle("mtn-1-5gb")).toBe("MTN 1 5GB");
  });

  it("does not treat a hyphenated human title as a slug", () => {
    /*
     * Structural detection, and the structure includes "no capitals". Anything with a capital in
     * it was written for a human.
     */
    expect(sanitizeProductTitle("DStv Compact-Plus")).toBe("DStv Compact-Plus");
    expect(sanitizeProductTitle("Pay-As-You-Go")).toBe("Pay-As-You-Go");
  });

  it("keeps a slug that is nothing but digits, rather than deleting the only name there is", () => {
    expect(sanitizeProductTitle("400-500")).toBe("400");
  });

  it("removes the trailing identifier clause in each form the write paths produce", () => {
    expect(sanitizeProductTitle("DStv Padi for IUC: 2488624255")).toBe("DStv Padi");
    expect(sanitizeProductTitle("Ikeja electricity for meter 0121567890")).toBe(
      "Ikeja electricity",
    );
    expect(sanitizeProductTitle("DStv Padi on 2488624255")).toBe("DStv Padi");
    expect(sanitizeProductTitle("DStv Padi (IUC: 2488624255)")).toBe("DStv Padi");
  });

  it("leaves a digit run that is part of the product name", () => {
    // Not anchored as an identifier clause, so nothing is removed.
    expect(sanitizeProductTitle("DStv Padi 2 Months")).toBe("DStv Padi 2 Months");
    expect(sanitizeProductTitle("Smile 15GB Bundle")).toBe("Smile 15GB Bundle");
  });

  it("unwraps a shouted internal channel name", () => {
    expect(sanitizeProductTitle("(FUNDING)")).toBe("Funding");
    expect(sanitizeProductTitle("(CARD_FUNDING)")).toBe("Card funding");
  });

  it("does not unwrap a parenthetical that is real prose", () => {
    expect(sanitizeProductTitle("(Renewal for June)")).toBe("(Renewal for June)");
  });
});

describe("sanitizeProductTitle: totality", () => {
  it("never returns undefined-ish text for absent input", () => {
    for (const empty of [null, undefined, "", "   ", "\n\t"]) {
      expect(sanitizeProductTitle(empty)).toBe("");
    }
  });

  it("survives a value that is not a string at all", () => {
    expect(sanitizeProductTitle(42)).toBe("42");
    expect(sanitizeProductTitle({})).toBe("[object Object]");
    expect(sanitizeProductTitle([])).toBe("");
    expect(() => sanitizeProductTitle(Symbol.iterator)).not.toThrow();
  });

  it("returns an unrecognised title trimmed and otherwise byte-identical", () => {
    const untouched = [
      "Rent",
      "Save for school fees",
      "Netflix Premium",
      "Ikeja Electric prepaid",
      "Transfer to Ada Obi",
      "Refund — transfer to Ada Obi failed",
      "N4,400 monthly",
      "AEDC Postpaid Band A",
    ];
    for (const title of untouched) {
      expect(sanitizeProductTitle(title)).toBe(title);
      expect(sanitizeProductTitle(`  ${title}  `)).toBe(title);
    }
  });

  it("is idempotent — cleaning a cleaned title changes nothing", () => {
    for (const raw of [
      "DStv DStv Padi",
      "DSTV (dstv-padi-n4-400) for IUC: 2488624255",
      "GOTV GOtv Jinja",
      "Ikeja Electric",
      "(FUNDING)",
    ]) {
      const once = sanitizeProductTitle(raw);
      expect(sanitizeProductTitle(once)).toBe(once);
    }
  });

  it("never returns a title that is only punctuation or a stranded separator", () => {
    for (const raw of ["for IUC: 2488624255", "on 2488624255", "· ", "()"]) {
      const out = sanitizeProductTitle(raw);
      // Either it cleaned to something with a word in it, or it kept the original verbatim.
      expect(out === raw.trim() || /[A-Za-z0-9]/.test(out)).toBe(true);
    }
  });
});

describe("formatCustomerIdentifier", () => {
  it("groups a smartcard the way the reported title should have", () => {
    expect(formatCustomerIdentifier("cable", "2488624255")).toBe("Smartcard 2488 6242 55");
  });

  it("groups a meter", () => {
    expect(formatCustomerIdentifier("electricity", "0121567890")).toBe("Meter 0121 5678 90");
  });

  it("does NOT mask or truncate — every digit survives", () => {
    /*
     * This is the customer's own meter on the customer's own screen. A masked meter number
     * cannot be checked against the number printed on the meter, which is the only reason
     * anybody reads it.
     */
    const raw = "0121567890";
    const shown = formatCustomerIdentifier("electricity", raw);
    expect(shown.replace(/\D/g, "")).toBe(raw);
    expect(shown).not.toContain("*");
    expect(shown).not.toContain("•");
    expect(shown).not.toContain("…");
  });

  it("labels a phone line for the airtime and data kinds", () => {
    expect(formatCustomerIdentifier("airtime", "08031234567")).toBe("Phone 0803 1234 567");
    expect(formatCustomerIdentifier("data", "08031234567")).toBe("Phone 0803 1234 567");
  });

  it("regroups a value that already had separators in it", () => {
    expect(formatCustomerIdentifier("cable", "2488-6242-55")).toBe("Smartcard 2488 6242 55");
    expect(formatCustomerIdentifier("cable", " 2488 624255 ")).toBe("Smartcard 2488 6242 55");
  });

  it("omits the label rather than guessing one for an unknown kind", () => {
    expect(formatCustomerIdentifier("carrier-pigeon", "2488624255")).toBe("2488 6242 55");
    expect(formatCustomerIdentifier(null, "2488624255")).toBe("2488 6242 55");
  });

  it("passes an alphanumeric reference through unchanged rather than dropping it", () => {
    expect(formatCustomerIdentifier("cable", "ABC-123-XY")).toBe("Smartcard ABC-123-XY");
  });

  it("returns '' for absent input, never 'undefined'", () => {
    for (const empty of [null, undefined, "", "   "]) {
      expect(formatCustomerIdentifier("cable", empty)).toBe("");
      expect(formatCustomerIdentifier(empty, empty)).toBe("");
    }
    expect(formatCustomerIdentifier(undefined, undefined)).not.toContain("undefined");
  });
});

describe("groupIdentifierDigits", () => {
  it("groups in fours with the remainder trailing", () => {
    expect(groupIdentifierDigits("2488624255")).toBe("2488 6242 55");
    expect(groupIdentifierDigits("12345678")).toBe("1234 5678");
    expect(groupIdentifierDigits("123")).toBe("123");
  });

  it("returns '' when there are no digits", () => {
    expect(groupIdentifierDigits("ABC")).toBe("");
    expect(groupIdentifierDigits(null)).toBe("");
  });
});

describe("productLine", () => {
  it("renders the whole line the way a receipt should read", () => {
    expect(productLine("cable", "dstv dstv-padi-n4-400", "2488624255")).toBe(
      "DStv Padi · Smartcard 2488 6242 55",
    );
    expect(productLine("electricity", "Ikeja electricity", "0121567890")).toBe(
      "Ikeja electricity · Meter 0121 5678 90",
    );
  });

  it("never leaves a stranded separator when a half is missing", () => {
    expect(productLine("cable", "DStv Padi", null)).toBe("DStv Padi");
    expect(productLine("cable", null, "2488624255")).toBe("Smartcard 2488 6242 55");
    expect(productLine("cable", null, null)).toBe("");
    expect(productLine(null, undefined, undefined)).toBe("");
  });
});
