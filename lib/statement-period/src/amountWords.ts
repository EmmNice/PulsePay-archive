/**
 * An amount, spelled out, so ₦2,000 cannot be mistaken for ₦20,000.
 *
 * Shared by the mobile transfer screen, the web transfer form and the admin ledger adjustment,
 * so it lives in this dependency-free package. Nigerian English: short scale, "and" before a
 * final part under a hundred ("One thousand and fifty"), kobo spelled separately, and no
 * "only" suffix.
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

/** The largest amount that will be spelled out, the top of the scale list. Larger returns null. */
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
  // "one hundred and five", not "one hundred five".
  return rest ? `${hundreds} and ${underThousand(rest)}` : hundreds;
}

/** Spell a whole number, for callers that want a count rather than money. */
export function wholeNumberToWords(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "";
  let n = Math.floor(value);
  if (n === 0) return "zero";

  // Name each three-digit group with its scale, skipping zero groups ("one million and five").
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
      // Beyond the named scales; the caller's cap should prevent this.
      return "";
    }
  }

  // "one thousand and fifty", but "one thousand five hundred": a hundreds phrase has its own "and".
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
 * Null for a non-finite value, a negative, zero, and anything above `MAX_SPELLABLE`.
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

  // Round to the kobo before splitting, so 1500.4999999 reads as 1500.50.
  const totalKobo = Math.round(value * 100);
  const naira = Math.floor(totalKobo / 100);
  const kobo = totalKobo % 100;

  // Rounding can take a tiny amount to zero.
  if (naira === 0 && kobo === 0) return null;

  const parts: string[] = [];
  if (naira > 0) {
    parts.push(`${wholeNumberToWords(naira)} naira`);
  }
  if (kobo > 0) {
    parts.push(`${wholeNumberToWords(kobo)} kobo`);
  }

  // Comma, not "and", because each part may already contain "and".
  return sentenceCase(parts.join(", "));
}
