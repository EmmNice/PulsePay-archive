/**
 * Turning a card-network merchant descriptor into something a customer can read.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT A DESCRIPTOR ACTUALLY IS
 * ─────────────────────────────────────────────────────────────────────────────
 * The string a card network carries for a purchase is not a merchant name. It is
 * a ~22-40 character field that acquirers pack with whatever helps THEM route and
 * reconcile: a channel prefix, an aggregator's name, the merchant's trading name
 * truncated to fit, an authorisation reference, and a country or city code.
 *
 *   POS-NETFLIX-US
 *   SPOTIFY P0ABC123
 *   SQ *AMAKA FOODS LEKKI
 *   AMZN Mktp US*2H4XY
 *   UBER   *TRIP
 *
 * Showing that raw is the complaint this module exists to answer. Parsing it is
 * unavoidably heuristic, so the design rule throughout is: **when a rule cannot
 * justify its answer, return null and let the caller show the raw string.** A
 * missing pretty name is a cosmetic loss. A confidently wrong merchant name on a
 * financial record is the thing a customer disputes a charge over.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS IS NOT THE PRIMARY SOURCE OF MERCHANT DATA
 * ─────────────────────────────────────────────────────────────────────────────
 * It should be read as a FALLBACK, not the mechanism. Swerv sends seven
 * structured merchant fields — `merchant_name`, `merchant_mcc`, `merchant_mid`,
 * `merchant_city`, `merchant_country`, `merchant_state`, `merchant_postal_code`
 * (see `payment/adapters/swerv/types.ts`). Six of them were being discarded and
 * `merchant_name` was being flattened into a free-text `description`, which is
 * why the app had nothing but a descriptor to show in the first place.
 *
 * That is fixed at the write site, so rows created from now on carry the
 * structured fields. This module exists because:
 *
 *   1. every row written BEFORE that fix has only the flattened description;
 *   2. `merchant_name` is itself a descriptor — acquirers populate it with the
 *      same packed string, so "NETFLIX.COM" and "POS-NETFLIX-US" both arrive in
 *      that field and both need cleaning;
 *   3. not every issuer sends structured fields at all.
 */

/** The tightest normalisation: what two strings share if they are the same brand. */
export function normaliseMerchantKey(input: string | null | undefined): string | null {
  const key = String(input ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return key.length > 0 ? key : null;
}

/**
 * Channel and instrument words that are never part of a trading name.
 *
 * Kept deliberately short. Every entry here is a word that CANNOT be the whole
 * merchant — "Pos" and "Visa" are not businesses a PulsePay customer buys from.
 * Words that could plausibly be part of a real name (STORE, SHOP, MART, GROUP)
 * are absent on purpose: stripping them turns "The Body Shop" into "The Body".
 */
const CHANNEL_NOISE = new Set([
  "pos", "atm", "web", "ecom", "ecommerce", "online", "internet",
  "purchase", "payment", "payments", "transaction", "txn", "trans",
  "debit", "credit", "card", "visa", "mastercard", "mc", "maestro", "verve",
  "recurring", "subscription", "sub", "auth", "authorisation", "authorization",
  "intl", "international", "domestic",
]);

/**
 * ISO-ish country and region codes acquirers append.
 *
 * Only stripped from the END of the descriptor (see `stripTrailingNoise`), because
 * a leading "NG" is far more likely to be part of a name than a country tag.
 */
const TRAILING_REGION = new Set([
  "us", "usa", "ng", "nga", "gb", "uk", "eu", "ca", "au", "nz", "za", "ke",
  "gh", "ie", "nl", "de", "fr", "es", "it", "se", "no", "dk", "fi", "ch",
  "at", "be", "pt", "pl", "in", "sg", "hk", "jp", "cn", "ae", "sa", "eg",
]);

/**
 * Cities that appear as a trailing location tag on Nigerian POS descriptors.
 *
 * Stripped only when trailing and only when something survives in front, so
 * "Lagos Bakery" keeps its name while "Amaka Foods Lekki" loses the branch tag.
 * The city is not lost — it arrives separately in `merchant_city` and is stored
 * in its own column.
 */
const TRAILING_CITY = new Set([
  "lagos", "abuja", "ibadan", "kano", "kaduna", "enugu", "benin", "jos",
  "ilorin", "abeokuta", "onitsha", "aba", "warri", "calabar", "uyo", "owerri",
  "portharcourt", "ph", "lekki", "ikeja", "yaba", "surulere", "vi", "ikoyi",
  "maitama", "wuse", "garki", "asokoro", "gwarinpa", "ajah", "festac",
]);

/**
 * Aggregators that put THEIR name first and the real merchant after a separator.
 *
 * This list is the difference between "Sq" and "Amaka Foods". It matters which
 * side of the `*` the merchant is on, and there is no way to tell from the string
 * alone — `SQ *AMAKA FOODS` has the merchant on the right, `GOOGLE *CLOUD` has it
 * on the left. So the split is driven by a known-aggregator list rather than a
 * guess, and anything not listed keeps its left-hand side.
 */
const AGGREGATOR_PREFIX = new Set([
  "sq", "square", "tst", "sp", "ic", "wpy", "eb", "paypal", "pp", "stripe",
  "paddle", "fs", "pwp", "chk", "shopify", "gumroad", "lemonsqueezy", "2co",
]);

/**
 * A token that is an authorisation reference rather than part of a name.
 *
 * Two shapes:
 *   - all digits, 3+ long ("1234567") — a terminal or reference number;
 *   - letters and digits mixed, 4+ long, at least a quarter digits ("P0ABC123").
 *
 * The digit-ratio floor is what keeps real names that contain a numeral. "9mobile"
 * is one digit in seven (0.14) and survives; "2H4XY" is two in five (0.40) and does
 * not. A flat "contains a digit" rule would have deleted 9mobile, T2, O2 and 7Up.
 */
export function isReferenceToken(token: string): boolean {
  if (/^\d{3,}$/.test(token)) return true;
  if (token.length < 4) return false;
  if (!/[a-z]/i.test(token) || !/\d/.test(token)) return false;
  const digits = (token.match(/\d/g) ?? []).length;
  return digits / token.length >= 0.25;
}

/** A bare domain sitting inside a descriptor, e.g. `APPLE.COM/BILL`. */
const DOMAIN_IN_DESCRIPTOR =
  /\b((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|co|ng|africa|shop|app|dev|ai|me|tv|store|online|site|xyz|info|biz|eu|uk|us|de|fr|nl|ca|au|za|ke|gh)(?:\.[a-z]{2})?)\b/i;

export interface ParsedDescriptor {
  /**
   * A display name, or null when no rule could justify one.
   *
   * Null is a real answer and callers must handle it — it means "show the raw
   * descriptor", not "show nothing".
   */
  label: string | null;
  /** Join key for the brand cache. Null whenever `label` is null. */
  key: string | null;
  /**
   * A domain read directly OUT of the descriptor.
   *
   * This is the highest-confidence signal available anywhere in the pipeline: the
   * merchant put its own domain in the field. It needs no lookup and no guess.
   */
  domain: string | null;
  /** Tokens removed, so a surprising result can be explained without a debugger. */
  stripped: string[];
}

const EMPTY: ParsedDescriptor = { label: null, key: null, domain: null, stripped: [] };

/**
 * Title-case a token, unless it is an acronym that should stay in capitals.
 *
 * "NETFLIX" should read "Netflix"; "KFC" should not read "Kfc".
 *
 * LENGTH CANNOT DECIDE THIS. The first attempt kept any token of four characters
 * or fewer that arrived in capitals — which is every short word in a descriptor,
 * because acquirers send the whole field in upper case. "THE BODY SHOP" came back
 * as "THE BODY SHOP", still shouting. Case carries no information in an input
 * that is entirely upper case, so it cannot be the signal.
 *
 * Vowels can. An acronym is a string of consonants nobody pronounces as a word:
 *
 *   KFC, DHL, MTN, DSTV   → no vowels  → left in capitals
 *   THE, BODY, SHOP, UBER → vowels     → title-cased
 *
 * Plus a digit clause for brands built around a numeral — 7UP and T2 read wrong as
 * "7up" and "T2" would be lost — bounded to four characters so "9MOBILE" still
 * becomes "9mobile" rather than staying in caps.
 */
function titleCaseToken(token: string): string {
  const hasVowel = /[aeiou]/i.test(token);
  const shortWithDigit = token.length <= 4 && /\d/.test(token);
  if (!hasVowel || shortWithDigit) return token.toUpperCase();
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

/**
 * Drop trailing region, city and reference tokens.
 *
 * Trailing only, and never down to nothing: a descriptor that is ENTIRELY a city
 * or a reference has no name to find, and `parseMerchantDescriptor` reports that
 * as null rather than returning a fragment.
 */
function stripTrailingNoise(tokens: string[], stripped: string[]): string[] {
  const out = [...tokens];
  while (out.length > 1) {
    const last = out[out.length - 1];
    const lowered = last.toLowerCase();
    const isNoise =
      TRAILING_REGION.has(lowered) ||
      TRAILING_CITY.has(lowered) ||
      CHANNEL_NOISE.has(lowered) ||
      isReferenceToken(last);
    if (!isNoise) break;
    stripped.push(out.pop() as string);
  }
  return out;
}

/**
 * Parse a raw descriptor into a display name, a join key, and any domain it
 * contained.
 *
 * Pure: no network, no database, no clock. Every input maps to exactly one output
 * forever, which is what makes the result safe to persist and to test.
 */
export function parseMerchantDescriptor(raw: string | null | undefined): ParsedDescriptor {
  const input = String(raw ?? "").trim();
  if (!input) return EMPTY;

  const stripped: string[] = [];

  /*
   * A domain in the descriptor short-circuits everything else.
   *
   * `APPLE.COM/BILL` needs no brand lookup and no scoring — the merchant named
   * itself. The label is derived from the domain's own second-level label so the
   * customer reads "Apple" rather than "Apple.com/bill".
   */
  const domainMatch = input.match(DOMAIN_IN_DESCRIPTOR);
  if (domainMatch) {
    const domain = domainMatch[1].toLowerCase().replace(/^www\./, "");
    const second = domain.split(".")[0];
    const label = titleCaseToken(second.replace(/-/g, " ")).trim();
    return {
      label: label || null,
      key: normaliseMerchantKey(second),
      domain,
      stripped,
    };
  }

  /*
   * Aggregator split. `SQ *AMAKA FOODS` is Amaka Foods, not Square.
   *
   * Only the listed aggregators hand over to the right-hand side; for everything
   * else the left side is the brand (`GOOGLE *CLOUD` is Google). An unknown
   * prefix keeping its left side is the conservative choice: it can be wrong
   * about which half is interesting, but it cannot invent a merchant.
   */
  let working = input;
  const starSplit = input.split(/\s*\*\s*/);
  if (starSplit.length >= 2) {
    const head = normaliseMerchantKey(starSplit[0]) ?? "";
    if (AGGREGATOR_PREFIX.has(head)) {
      stripped.push(starSplit[0].trim());
      working = starSplit.slice(1).join(" ");
    } else {
      working = starSplit[0];
      stripped.push(...starSplit.slice(1).map((s) => s.trim()).filter(Boolean));
    }
  }

  // Separators acquirers use interchangeably with spaces.
  let tokens = working
    .split(/[\s\-_/,.|#]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  // Leading channel words: POS-NETFLIX-US starts with a channel, not a brand.
  while (tokens.length > 1 && CHANNEL_NOISE.has(tokens[0].toLowerCase())) {
    stripped.push(tokens.shift() as string);
  }

  tokens = stripTrailingNoise(tokens, stripped);

  /*
   * Everything that is not part of a name: interior reference tokens
   * (`MERCHANT 8837 LTD`), bare numbers, and any channel word that survived
   * because it was not at the start.
   *
   * Recorded in `stripped` as they go, so a surprising label can be explained
   * from the stored row without re-running the parser.
   */
  const meaningful: string[] = [];
  for (const token of tokens) {
    const isNoise =
      CHANNEL_NOISE.has(token.toLowerCase()) || isReferenceToken(token) || /^\d+$/.test(token);
    if (isNoise) stripped.push(token);
    else meaningful.push(token);
  }

  /*
   * Nothing meaningful left. A descriptor consisting only of channel words,
   * numbers or a city has no merchant in it, and saying so is more useful than
   * returning "Pos" or "1234567" and calling it a brand.
   */
  if (meaningful.length === 0) return { ...EMPTY, stripped };

  const label = meaningful.map(titleCaseToken).join(" ").replace(/\s+/g, " ").trim();
  if (!label) return { ...EMPTY, stripped };

  return {
    label,
    key: normaliseMerchantKey(label),
    domain: null,
    stripped,
  };
}

/**
 * Does this string look like a machine-generated card descriptor, as opposed to a
 * sentence this codebase wrote itself?
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THIS EXISTS BECAUSE OF A BUG FOUND IN PRODUCTION DATA
 * ─────────────────────────────────────────────────────────────────────────────
 * Not every `card_transactions` row is a purchase. Fundings, fees, withdrawals and
 * provider charges all write a HUMAN SENTENCE into `description`, and the first
 * version of this module happily fed those to the descriptor parser. Run against
 * the rows actually sitting in production, it produced:
 *
 *   "Fund from ₦2,000 at rate 1674.75"  →  "Fund From ₦2 At Rate"
 *   "Withdraw to wallet — ₦3,300 received"  →  "Withdraw To Wallet — ₦3 Received"
 *   "Monthly card maintenance fee"  →  "Monthly Maintenance Fee"
 *   "Fund NGN card from wallet"  →  "Fund NGN From Wallet"
 *
 * The first two LOSE THE AMOUNT, because the parser strips digit-heavy tokens as
 * authorisation references — correct for `P0ABC123`, catastrophic for `₦2,000`. The
 * others silently drop the word "card", because it is on the channel-noise list.
 *
 * Five of the six descriptions in production were mangled. That would have shipped
 * a statement where a funding row did not say how much was funded.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE TEST: CASE
 * ─────────────────────────────────────────────────────────────────────────────
 * Acquirers send descriptors in upper case — `POS-NETFLIX-US`, `NETFLIX.COM`. Every
 * sentence this codebase generates contains lowercase prose. So the presence of a
 * lowercase letter is a reliable, cheap signal that a string is ours and must be
 * left exactly as written.
 *
 * It is deliberately biased toward NOT parsing. A genuinely mixed-case legacy
 * descriptor like `AMZN Mktp US` is left raw, which is merely the status quo; the
 * failure in the other direction rewrites a financial record. And the cost is
 * temporary either way — rows written from now on carry the provider's
 * `merchant_name`, which does not go through this check at all.
 */
function looksLikeMachineDescriptor(value: string): boolean {
  return !/[a-z]/.test(value);
}

/**
 * The best available descriptor for a transaction row, or null when there is none
 * that is safe to parse.
 *
 * Prefers the provider's structured `merchant_name` — that field IS a descriptor by
 * definition, whatever its casing, so it is returned as-is.
 *
 * The legacy `description` fallback is guarded, because that column holds both old
 * flattened descriptors AND sentences we wrote. See `looksLikeMachineDescriptor`.
 *
 * The `(category)` suffix the old write site appended is removed before the check
 * and before parsing: `"NETFLIX.COM (subscription)"` is a string WE composed, and
 * feeding our own formatting back in would both defeat the case test and have the
 * parser treat "subscription" as part of the merchant's name.
 */
export function descriptorFor(row: {
  merchantName?: string | null;
  description?: string | null;
}): string | null {
  const structured = String(row.merchantName ?? "").trim();
  if (structured) return structured;

  const legacy = String(row.description ?? "").trim();
  if (!legacy) return null;

  // Our own generic placeholder carries no merchant information.
  if (legacy.toLowerCase() === "card transaction") return null;

  const withoutCategory = legacy.replace(/\s*\([^)]*\)\s*$/, "").trim();
  if (!withoutCategory) return null;

  /*
   * A sentence of ours. Returning null means the caller falls back to the raw
   * description, which is what a customer should read for a funding or a fee.
   */
  if (!looksLikeMachineDescriptor(withoutCategory)) return null;

  return withoutCategory;
}
