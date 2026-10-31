/*
 * Reading numbers out of what the customer wrote: amounts, rates, terms. Deterministic, so the
 * benchmark can assert exactly what each question was understood to contain.
 */

export interface FoundAmount {
  value: number;
  index: number;
  end: number;
  /** Text around the amount, lowercased, for deciding what it is. */
  before: string;
  after: string;
}

const AMOUNT_RE =
  /(?:₦|ngn\s*|n(?=\d))?\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s*(k|m|million|thousand|mil|bn|billion)(?![a-z]))?(?![\d%])/gi;

function scale(suffix: string | undefined): number {
  switch ((suffix ?? "").toLowerCase()) {
    case "k":
    case "thousand":
      return 1_000;
    case "m":
    case "mil":
    case "million":
      return 1_000_000;
    case "bn":
    case "billion":
      return 1_000_000_000;
    default:
      return 1;
  }
}

/**
 * Every naira amount in the text. A bare small number is only an amount when it has a currency mark
 * or a k/m suffix, so "3 months" and "2 children" are not read as money.
 */
export function extractAmounts(text: string): FoundAmount[] {
  const s = String(text ?? "");
  const lower = s.toLowerCase();
  const out: FoundAmount[] = [];
  for (const m of s.matchAll(AMOUNT_RE)) {
    const raw = m[0];
    const number = Number(m[1]!.replace(/,/g, ""));
    if (!Number.isFinite(number)) continue;
    const suffix = m[2];
    const marked = /₦|ngn|^\s*n\d/i.test(raw) || !!suffix;
    const value = number * scale(suffix);
    const index = m.index ?? 0;
    const end = index + raw.length;
    const after = lower.slice(end, end + 30);
    const before = lower.slice(Math.max(0, index - 40), index);
    // "3 months", "12 days", "2 years", "15%" are not amounts.
    if (!marked && /^\s*(?:%|percent|per ?cent|day|days|week|weeks|month|months|year|years|yr|yrs|kids|children|people|times|th\b|st\b|nd\b|rd\b)/.test(after)) continue;
    if (!marked && value < 500) continue;
    if (value <= 0 || value > 10_000_000_000) continue;
    out.push({ value, index, end, before, after });
  }
  return out;
}

/**
 * Whether an amount is stated per year: "₦6m a year", "₦6m per annum", "₦6m p.a.", "annual salary of ₦6m".
 * Anchored to the words right next to the amount, so "₦100,000 a month. How much PAYE…" is monthly:
 * an unanchored "pa" used to match the start of "PAYE".
 */
export function isYearlyAmount(a: FoundAmount): boolean {
  return (
    /^\s*(?:a|per|every|each|\/)?\s*(?:year|yr|annum)\b|^\s*(?:yearly|annually|p\.?a\.?(?![a-z]))/.test(a.after) ||
    /\b(?:annual|yearly)\s+(?:gross\s+)?(?:salary|income|pay|earnings|rent)?\s*(?:is|of|:)?\s*$/.test(a.before)
  );
}

/** Whether an amount is stated per month: "₦150k a month", "₦150k monthly", "₦150k every month". */
export function isMonthlyAmount(a: FoundAmount): boolean {
  return /^\s*(?:a|per|every|each|\/)\s*(?:month|mth|mo)\b|^\s*monthly\b/.test(a.after) || /\bmonthly\s+(?:\w+\s+){0,2}(?:is|of)?\s*$/.test(a.before);
}

/** The first amount whose nearby words match `pattern`. */
export function amountNear(amounts: readonly FoundAmount[], pattern: RegExp): FoundAmount | null {
  return amounts.find((a) => pattern.test(a.before.slice(-28)) || pattern.test(a.after.slice(0, 22))) ?? null;
}

export interface FoundRate {
  value: number;
  period: "month" | "year" | "term" | "unspecified";
  index: number;
}

export function extractRates(text: string): FoundRate[] {
  const lower = String(text ?? "").toLowerCase();
  const out: FoundRate[] = [];
  for (const m of lower.matchAll(/(\d+(?:\.\d+)?)\s*(?:%|percent|per ?cent)/g)) {
    const after = lower.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 30);
    const period: FoundRate["period"] = /^\s*(?:per|a|every|\/|each)?\s*(?:month|monthly|mo\b)|^\s*monthly/.test(after)
      ? "month"
      : /^\s*(?:per|a|every|\/|each)?\s*(?:year|annum|annual|yr)|^\s*(?:p\.?a\.?|yearly|annually)/.test(after)
        ? "year"
        : /^\s*(?:for|in|over)\s+\d+\s*(?:day|days|week|weeks)/.test(after)
          ? "term"
          : "unspecified";
    out.push({ value: Number(m[1]), period, index: m.index ?? 0 });
  }
  return out;
}

/** A term in days: "30 days", "21-day", or weeks ("2 weeks", "two weeks", "a week") as days. */
export function extractDays(text: string): number | null {
  const s = String(text ?? "");
  const m = /(\d{1,3})\s*(?:-|\s)?days?\b/i.exec(s);
  if (m) {
    const n = Number(m[1]);
    return n >= 1 && n <= 730 ? n : null;
  }
  const w = /\b(\d{1,2}|a|one|two|three|four|six|eight)\s*(?:-|\s)?weeks?\b/i.exec(s);
  if (!w) return null;
  const words: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, six: 6, eight: 8 };
  const n = /^\d+$/.test(w[1]!) ? Number(w[1]) : words[w[1]!.toLowerCase()]!;
  return n >= 1 && n <= 104 ? n * 7 : null;
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  eighteen: 18, twenty: 20, "twenty-four": 24, thirty: 30, "thirty-six": 36,
};

/** A duration in months: "6 months", "two years", "18 mths". */
export function extractMonthsSpan(text: string): number | null {
  const lower = String(text ?? "").toLowerCase();
  const m = /\b(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|eighteen|twenty|twenty-four|thirty|thirty-six)\s*(months?|mths?|mos?|years?|yrs?)\b/.exec(lower);
  if (!m) {
    // "for a year", "in a year's time", "over half a year".
    if (/\b(?:for|in|within|over)\s+(?:a|one)\s+year\b/.test(lower)) return 12;
    if (/\bhalf a year\b/.test(lower)) return 6;
    return null;
  }
  const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : WORD_NUMBERS[m[1]!];
  if (!n) return null;
  const months = /^y/.test(m[2]!) ? n * 12 : n;
  return months >= 1 && months <= 600 ? months : null;
}

/** "9 months" / "by June 2027" / "in 2 years" measured from `now`. */
export function extractHorizonMonths(text: string, now: Date): number | null {
  const span = extractMonthsSpan(text);
  if (span) return span;
  const lower = String(text ?? "").toLowerCase();
  const NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
  const named = new RegExp(`\\b(?:by|before|in|for)\\s+(${NAMES.join("|")})(?:\\s+(\\d{4}))?\\b`).exec(lower);
  if (!named) return null;
  const month = NAMES.indexOf(named[1]!);
  const year = named[2] ? Number(named[2]) : month > now.getUTCMonth() ? now.getUTCFullYear() : now.getUTCFullYear() + 1;
  const months = (year - now.getUTCFullYear()) * 12 + (month - now.getUTCMonth());
  return months >= 1 && months <= 600 ? months : null;
}
