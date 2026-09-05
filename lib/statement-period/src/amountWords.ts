/**
 * An amount, spelled out, so ₦2,000 cannot be mistaken for ₦20,000.
 *
 * ## Why this exists
 *
 * A digit's worth of difference in a transfer is the most expensive typo in the product, and
 * the two figures look almost identical in a text field — `20000` and `200000` differ by one
 * character in the middle of a run of zeros, exactly where the eye does not count. Grouping
 * helps ("20,000" versus "200,000") and it is not enough on its own, because the customer has
 * to count groups. Words remove the counting: "Twenty thousand naira" and "Two hundred
 * thousand naira" cannot be confused at a glance.
 *
 * ## Where it lives, and why
 *
 * In `@workspace/statement-period` rather than in either client, because the SAME preview has
 * to appear on the mobile transfer screen, the web transfer form and the admin ledger
 * adjustment. Three copies of number-to-words is three chances to disagree about ₦1,500,000,
 * and this package is already the shared, dependency-free, cross-platform home for money and
 * date formatting that all three consume. It imports nothing.
 *
 * ## Nigerian English conventions
 *
 * - Short scale: thousand, million, billion, trillion.
 * - "And" before the final component under a hundred, as spoken: "One thousand and fifty".
 * - Kobo spelled out separately when present, because "fifty kobo" is how it is said, not
 *   "point five naira".
 * - No "only" suffix. That is cheque-writing convention and reads as officialese on a phone.
 */

const ONES = [
  "",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
] as const;

const TENS = [
  "",
  "",
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
] as const;

/** Short scale, in ascending order of magnitude. */
const SCALES = ["", "thousand", "million", "billion", "trillion"] as const;

/**
 * The largest amount that will be spelled out.
 *
 * Just under a quadrillion — the top of the scale list. Beyond it the words would be wrong
 * rather than merely long, and a figure that large in a naira field is a paste accident, so
 * returning null and showing nothing is more honest than inventing a scale name.
 */
export const MAX_SPELLABLE = 999_999_999_999_999;

/** Spell a number below 1000. */
function underThousand(n: number): string {
  if (n < 20) return ONES[n];
  if (n < 100) {
    const tens = TENS[Math.floor(n / 10)];
    const ones = ONES[n % 10];
    return ones ? `${tens}-${ones}` : tens;
  }
  const hundreds = `${ONES[Math.floor(n / 100)]} hundred`;
  const rest = n % 100;
  // "And" after hundred, as spoken: "one hundred and five", never "one hundred five".
  return rest ? `${hundreds} and ${underThousand(rest)}` : hundreds;
}

/**
 * Spell a whole number. Returns "" for 0 — callers decide what zero should say.
 *
 * Exported for the rare caller that wants a count rather than money.
 */
export function wholeNumberToWords(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "";
  let n = Math.floor(value);
  if (n === 0) return "zero";

  /*
   * Split into three-digit groups from the least significant end, then name each group with its
   * scale. Groups that are zero are skipped entirely, which is what stops
   * "one million zero thousand five".
   */
  const groups: string[] = [];
  let scale = 0;
  while (n > 0) {
    const group = n % 1000;
    if (group > 0) {
      const name = SCALES[scale];
      groups.unshift(name ? `${underThousand(group)} ${name}` : underThousand(group));
    }
    n = Math.floor(n / 1000);
    scale++;
    if (scale >= SCALES.length && n > 0) {
      // Beyond the named scales. The caller's cap should have prevented this.
      return "";
    }
  }

  /*
   * "And" before a final group under 100, as spoken: "one thousand and fifty", but
   * "one thousand five hundred" — the "and" belongs before a bare tens/ones tail, not before
   * a hundreds phrase which already carries its own.
   */
  if (groups.length > 1) {
    const last = groups[groups.length - 1];
    const isBareTail = !last.includes("hundred") && !SCALES.slice(1).some((s) => last.endsWith(s));
    if (isBareTail) {
      return `${groups.slice(0, -1).join(" ")} and ${last}`;
    }
  }

  return groups.join(" ");
}

/** Capitalise the first letter only. "Twenty thousand naira", not "Twenty Thousand Naira". */
function sentenceCase(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/**
 * A naira amount in words, or null when there is nothing worth saying.
 *
 * Null for: a non-finite value, a negative, zero, and anything above `MAX_SPELLABLE`. Every
 * one of those must render as NO preview rather than as a guess — a field showing
 * "Zero naira" while the customer is mid-type is noise, and a wrong scale name on a large
 * figure is worse than silence.
 *
 * @example
 *   amountToWords(2000)      // "Two thousand naira"
 *   amountToWords(20000)     // "Twenty thousand naira"
 *   amountToWords(200000)    // "Two hundred thousand naira"
 *   amountToWords(1500.5)    // "One thousand five hundred naira, fifty kobo"
 */
export function amountToWords(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value <= 0) return null;
  if (value > MAX_SPELLABLE) return null;

  /*
   * Rounded to the kobo BEFORE splitting, so 0.005 does not become "zero naira" with a kobo
   * part of 1 — and so a float like 1500.4999999 reads as the 1500.50 the customer typed.
   */
  const totalKobo = Math.round(value * 100);
  const naira = Math.floor(totalKobo / 100);
  const kobo = totalKobo % 100;

  // Rounding can take a tiny amount to zero. Nothing honest to say about it.
  if (naira === 0 && kobo === 0) return null;

  const parts: string[] = [];
  if (naira > 0) {
    parts.push(`${wholeNumberToWords(naira)} naira`);
  }
  if (kobo > 0) {
    parts.push(`${wholeNumberToWords(kobo)} kobo`);
  }

  /*
   * Comma-separated rather than "and", because "and" is already doing work inside each part —
   * "One thousand and fifty naira and fifty kobo" is a sentence nobody can parse.
   */
  return sentenceCase(parts.join(", "));
}
