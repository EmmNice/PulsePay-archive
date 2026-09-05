/**
 * Amounts in words — the check against the most expensive typo in the product.
 *
 * A digit's difference in a transfer is the mistake that costs real money, and `20000` versus
 * `200000` differ by one character in the middle of a run of zeros, exactly where the eye does
 * not count. Grouping helps and is not enough, because the customer still has to count groups.
 * Words remove the counting.
 *
 * So the assertions that matter most here are the three-way distinctions: ₦2,000 / ₦20,000 /
 * ₦200,000 must read as obviously different sentences.
 */
import { describe, it, expect } from "vitest";
import { MAX_SPELLABLE, amountToWords, wholeNumberToWords } from "@workspace/statement-period";

describe("the confusions this exists to prevent", () => {
  it.each([
    [2_000, "Two thousand naira"],
    [20_000, "Twenty thousand naira"],
    [200_000, "Two hundred thousand naira"],
    [2_000_000, "Two million naira"],
  ])("%d reads as %s", (value, expected) => {
    expect(amountToWords(value)).toBe(expected);
  });

  it("gives the three lookalikes visibly different sentences", () => {
    const words = [2_000, 20_000, 200_000].map((n) => amountToWords(n));
    expect(new Set(words).size).toBe(3);
    // And not merely different — different in the FIRST words, where the eye lands.
    expect(words.map((w) => w!.split(" ")[0])).toEqual(["Two", "Twenty", "Two"]);
    expect(words[0]).not.toContain("hundred");
    expect(words[2]).toContain("hundred");
  });
});

describe("ordinary amounts", () => {
  it.each([
    [1, "One naira"],
    [15, "Fifteen naira"],
    [21, "Twenty-one naira"],
    [50, "Fifty naira"],
    [99, "Ninety-nine naira"],
    [100, "One hundred naira"],
    [105, "One hundred and five naira"],
    [150, "One hundred and fifty naira"],
    [500, "Five hundred naira"],
    [1_000, "One thousand naira"],
    [1_050, "One thousand and fifty naira"],
    [1_500, "One thousand five hundred naira"],
    [5_000, "Five thousand naira"],
    [10_000, "Ten thousand naira"],
    [15_000, "Fifteen thousand naira"],
    [100_000, "One hundred thousand naira"],
    [250_000, "Two hundred and fifty thousand naira"],
    [1_000_000, "One million naira"],
    [1_500_000, "One million five hundred thousand naira"],
  ])("%d → %s", (value, expected) => {
    expect(amountToWords(value)).toBe(expected);
  });
});

describe("Nigerian English conventions", () => {
  it('hyphenates compound tens, as they are written', () => {
    expect(amountToWords(42)).toBe("Forty-two naira");
    expect(amountToWords(99_000)).toBe("Ninety-nine thousand naira");
  });

  it('says "and" before a bare tail, as it is spoken', () => {
    // "One thousand and fifty", never "one thousand fifty".
    expect(amountToWords(1_050)).toContain("thousand and fifty");
    expect(amountToWords(1_000_005)).toContain("million and five");
  });

  it('does NOT say "and" before a hundreds phrase, which carries its own', () => {
    /*
     * "One thousand five hundred", not "one thousand and five hundred" — the "and" belongs
     * inside the hundreds phrase ("five hundred and twenty"), not before it.
     */
    expect(amountToWords(1_500)).toBe("One thousand five hundred naira");
    expect(amountToWords(1_520)).toBe("One thousand five hundred and twenty naira");
  });

  it("skips empty scale groups", () => {
    // The classic bug: "one million zero thousand five".
    expect(amountToWords(1_000_005)).not.toContain("zero");
    expect(amountToWords(1_000_005)).toBe("One million and five naira");
  });

  it("is sentence case, not title case", () => {
    /*
     * "Twenty thousand naira" — a preview under a field is a phrase, and title case reads as a
     * heading. It also makes the words harder to scan against the digits above them.
     */
    expect(amountToWords(20_000)).toBe("Twenty thousand naira");
  });

  it('has no "only" suffix', () => {
    // Cheque-writing convention. On a phone it reads as officialese.
    expect(amountToWords(20_000)).not.toMatch(/only/i);
  });
});

describe("kobo", () => {
  it("spells kobo separately, as it is said", () => {
    expect(amountToWords(1_500.5)).toBe("One thousand five hundred naira, fifty kobo");
    expect(amountToWords(0.5)).toBe("Fifty kobo");
    expect(amountToWords(0.01)).toBe("One kobo");
  });

  it("omits kobo entirely when there is none", () => {
    expect(amountToWords(2_000)).toBe("Two thousand naira");
    expect(amountToWords(2_000.0)).toBe("Two thousand naira");
  });

  it("rounds to the kobo rather than inventing precision", () => {
    /*
     * `1500.4999999` is what a float arithmetic path produces for the ₦1,500.50 the customer
     * typed. Reading it as 49 kobo would make the preview disagree with the field.
     */
    expect(amountToWords(1_500.4999999)).toBe("One thousand five hundred naira, fifty kobo");
    expect(amountToWords(0.994)).toBe("Ninety-nine kobo");
    expect(amountToWords(0.999)).toBe("One naira");
  });

  it("says nothing for an amount that rounds away to nothing", () => {
    // "Zero naira" under a field the customer is still typing into is noise.
    expect(amountToWords(0.001)).toBeNull();
  });
});

describe("nothing worth saying renders NOTHING", () => {
  it.each([0, -1, -20_000, NaN, Infinity, -Infinity, null, undefined])(
    "returns null for %o",
    (value) => {
      /*
       * Null, never a placeholder. A preview reading "Zero naira" while the field is empty
       * looks like a stuck control, and a negative or non-finite value is a bug upstream that
       * this must not dress up as a figure.
       */
      expect(amountToWords(value as number)).toBeNull();
    },
  );

  it.each(["2000", {}, [], true])("returns null for the non-number %o", (value) => {
    expect(amountToWords(value as unknown as number)).toBeNull();
  });
});

describe("the ceiling", () => {
  it("spells the largest amount it claims to", () => {
    const words = amountToWords(MAX_SPELLABLE);
    expect(words).not.toBeNull();
    expect(words).toContain("trillion");
  });

  it("refuses anything larger rather than inventing a scale name", () => {
    /*
     * Beyond the named scales the words would be WRONG, not merely long — and a figure that
     * size in a naira field is a paste accident. Silence beats a confident quadrillion.
     */
    expect(amountToWords(MAX_SPELLABLE + 1)).toBeNull();
    expect(amountToWords(1e18)).toBeNull();
  });

  it("handles the boundary of each scale", () => {
    expect(amountToWords(999)).toBe("Nine hundred and ninety-nine naira");
    expect(amountToWords(1_000_000_000)).toBe("One billion naira");
    expect(amountToWords(1_000_000_000_000)).toBe("One trillion naira");
  });
});

describe("wholeNumberToWords", () => {
  it("names zero, unlike the money formatter", () => {
    // A count of zero is a real answer; an amount of zero is an empty field.
    expect(wholeNumberToWords(0)).toBe("zero");
  });

  it("is lowercase, so callers choose the casing", () => {
    expect(wholeNumberToWords(20_000)).toBe("twenty thousand");
  });

  it("truncates rather than rounding, because it is a count", () => {
    expect(wholeNumberToWords(5.9)).toBe("five");
  });
});
