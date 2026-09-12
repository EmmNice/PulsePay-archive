/**
 * Turning a stored bill/subscription title into something a human wants to read.
 *
 * ## The defect
 *
 * Three different write paths put three different kinds of machine text in front of customers
 * and admins:
 *
 *   · `DStv DStv Padi`                              — the brand prefixed onto a label that already
 *                                                     starts with the brand.
 *   · `DSTV (dstv-padi-n4-400) for IUC: 2488624255` — the provider's own SLUG spliced into prose,
 *                                                     plus a bare fourteen-digit run.
 *   · `Ikeja electricity for meter 0121567890`       — a bare meter number nobody can read back.
 *
 * ## Why this is display-only, and why it runs on READ
 *
 * The slug is load-bearing. `subscriptions.billerParams.planName` (`dstv-padi-n4-400`), `itemId`
 * and the `productKey` that `subscriptions/billerTarget.ts` rebuilds as `provider:planName` on
 * EVERY renewal are what drive 9PSB's `resolveBillerId`/`resolveBillsItemId` and the VTpass
 * `serviceID:variation_code` map. Rewriting any of them — at write time, or by "tidying" the
 * stored value — stops renewals resolving to a product and stops vends going out. So nothing here
 * touches storage: this module only ever produces a string to render, and every caller keeps the
 * raw value alongside it.
 *
 * Running on read is also what fixes the rows that already exist. A write-side change would leave
 * every historical subscription and every historical ledger note exactly as ugly as it is today,
 * and no migration is permitted (nor wanted — the raw text is the audit trail).
 *
 * This is the same shape as `transactions/customerFacing.ts`: a pure, total, read-time cleaner,
 * mirrored in the mobile app (`pulsepay-mobile/lib/subscriptionsLogic.ts`) because there is no
 * shared runtime package between the two.
 *
 * ## Why the slug is detected STRUCTURALLY
 *
 * There is no list of package names here, deliberately. Bouquets are added and withdrawn by the
 * providers continuously, and a hardcoded list would silently stop cleaning the day DStv renamed
 * a bouquet — the failure mode being invisible ugliness, which is the kind nobody reports twice.
 * A slug is recognised by its SHAPE: an all-lowercase run of alphanumerics joined by hyphens,
 * optionally ending in a price-ish segment (`n4-400`, `-900`). That shape is a property of how
 * every biller catalogue slugifies (`billerCatalogue.slugifyPlanName`), not of any one package.
 *
 * ## Totality
 *
 * Every function returns a string for every input, including `null`, `undefined`, a number and a
 * bare object. Nothing throws, because these run inside `res.json` serialisers and a page of
 * transaction history must never 500 over a cosmetic concern. A title that matches none of the
 * rules comes back trimmed and otherwise BYTE-IDENTICAL — the bar being that this may make a
 * title nicer but may never destroy one.
 */

/**
 * Brands whose canonical casing is not what title-casing would produce.
 *
 * Applied ONLY to a token recovered from a slug — where the original casing was already thrown
 * away by slugification, so there is nothing to preserve and something has to be chosen. A token
 * the customer's own text supplied is never re-cased by this module.
 *
 * Not a package list: these are the brand marks themselves, which change on the timescale of a
 * rebrand rather than of a tariff.
 */
const BRAND_CASING: Record<string, string> = {
  dstv: "DStv",
  gotv: "GOtv",
  startimes: "StarTimes",
  showmax: "Showmax",
  netflix: "Netflix",
  mtn: "MTN",
  glo: "Glo",
  airtel: "Airtel",
  smile: "Smile",
  spectranet: "Spectranet",
  tv: "TV",
  hd: "HD",
  sd: "SD",
};

/** The label to put in front of a formatted customer identifier, by bill kind. */
const IDENTIFIER_LABELS: Record<string, string> = {
  cable: "Smartcard",
  tv: "Smartcard",
  electricity: "Meter",
  airtime: "Phone",
  data: "Phone",
};

/**
 * A whole token that is a provider slug.
 *
 * Requires at least one hyphen and forbids any uppercase: `dstv-padi-n4-400` matches,
 * `Padi` does not, and neither does `DStv`. That asymmetry is the point — a lowercase
 * hyphenated run is machine output, whereas anything carrying capitals was written for a human
 * and is left alone.
 */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;

/**
 * A trailing segment of a slug that encodes the PRICE rather than the product.
 *
 * `n4-400` arrives as the two segments `n4` and `400`; `-900` as `900`. Both are noise on a
 * title, and both are already carried exactly by the transaction's own amount.
 *
 * Only stripped from the END, and only while every remaining trailing segment matches, so
 * `mtn-1-5gb` keeps its `1` and its `5gb` — `5gb` is not price-ish, so the walk stops before it.
 */
const PRICEISH_SEGMENT = /^(?:n\d[\d.,]*|\d[\d.,]*)$/i;

/**
 * The identifier clause a write path appended to a title: `for IUC: 2488624255`,
 * `for meter 0121567890`, `on 2488624255`.
 *
 * Removed from the TITLE because it is metadata, not a product name, and it is re-rendered
 * properly by `formatCustomerIdentifier` where the caller has somewhere to put it. Anchored to
 * the end so a digit run in the middle of a real title is never touched.
 */
const IDENTIFIER_CLAUSES = [
  /\s*[·|,-]?\s*\bfor\s+(?:iuc|smart\s?card|smartcard|meter|account|customer)\s*(?:number|no\.?|#)?\s*:?\s*[\d\s-]{4,}\s*$/i,
  /\s*[·|,-]?\s*\b(?:iuc|smart\s?card|smartcard|meter|account)\s*(?:number|no\.?|#)?\s*:\s*[\d\s-]{4,}\s*$/i,
  /\s*[·|,-]?\s*\bon\s+[\d][\d\s-]{5,}\s*$/i,
  /\s*\(\s*(?:iuc|smart\s?card|smartcard|meter|account)\s*:?\s*[\d\s-]{4,}\s*\)\s*$/i,
];

const text = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

/** Squash runs of whitespace and drop the punctuation a removal leaves stranded. */
function tidy(s: string): string {
  return s
    .replace(/\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([·,;:])/g, "$1")
    .replace(/^[\s·|,;:—-]+/, "")
    .replace(/[\s·|,;:—-]+$/, "")
    .trim();
}

/** `dstv` → `DStv`, `padi` → `Padi`. Only ever applied to a token recovered from a slug. */
function caseBrand(segment: string): string {
  const known = BRAND_CASING[segment.toLowerCase()];
  if (known) return known;
  if (/\d/.test(segment)) return segment.toUpperCase(); // 1.5GB, N4
  return segment.charAt(0).toUpperCase() + segment.slice(1);
}

/**
 * `dstv-padi-n4-400` → `DStv Padi`. Returns '' when nothing survives, so the caller can decide
 * to keep the slug rather than render a gap.
 */
function humaniseSlug(slug: string): string {
  const segments = slug.split("-").filter(Boolean);
  // Walk the price-ish tail off, but never leave nothing behind: a slug that is ALL digits
  // ("400-500") is not a price tail, it is the only name we have.
  let end = segments.length;
  while (end > 1 && PRICEISH_SEGMENT.test(segments[end - 1]!)) end -= 1;
  const kept = segments.slice(0, end);
  if (kept.length === 0) return "";
  return kept.map(caseBrand).join(" ");
}

/**
 * Drop a brand token that is immediately repeated: `DStv DStv Padi` → `DStv Padi`.
 *
 * The LATER token is the one kept, because it is the one belonging to the product label; the
 * earlier one is the prefix a write path bolted on. That is why `GOTV GOtv Jinja` comes back as
 * `GOtv Jinja` and not `GOTV Jinja`.
 *
 * Only ADJACENT, case-insensitively EQUAL tokens collapse. A single leading brand is never
 * stripped — `Ikeja Electric` and `DStv Compact` come back untouched — because a title with the
 * brand removed is a worse title, not a cleaner one. Looping handles `DStv DSTV DStv Padi`.
 */
function collapseRepeatedBrand(s: string): string {
  const tokens = s.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const next = tokens[i + 1];
    if (next && tokens[i]!.toLowerCase() === next.toLowerCase()) continue; // keep the later one
    out.push(tokens[i]!);
  }
  return out.join(" ");
}

/**
 * A bill/subscription title, cleaned for display.
 *
 * The raw value is never modified in place and never persisted — callers attach the result as a
 * separate field. See the module docblock for why.
 *
 * @example
 * sanitizeProductTitle("DStv DStv Padi")                              // "DStv Padi"
 * sanitizeProductTitle("GOTV GOtv Jinja")                             // "GOtv Jinja"
 * sanitizeProductTitle("DSTV (dstv-padi-n4-400) for IUC: 2488624255") // "DStv Padi"
 * sanitizeProductTitle("dstv dstv-padi-n4-400")                       // "DStv Padi"
 * sanitizeProductTitle("Ikeja Electric")                              // "Ikeja Electric" (untouched)
 * sanitizeProductTitle(null)                                          // ""
 */
export function sanitizeProductTitle(raw: unknown): string {
  const original = text(raw).trim();
  if (!original) return "";

  let s = original;

  // 1. The identifier clause is metadata, not a name. Re-rendered by formatCustomerIdentifier.
  for (const clause of IDENTIFIER_CLAUSES) s = s.replace(clause, "");

  // 2. A parenthesised slug becomes the product name it stands for.
  s = s.replace(/\(\s*([a-z0-9]+(?:-[a-z0-9]+)+)\s*\)/g, (whole, slug: string) => {
    const human = humaniseSlug(slug);
    return human || whole;
  });

  // 3. A bare slug token does too.
  s = s
    .split(/\s+/)
    .map((token) => {
      if (!SLUG.test(token)) return token;
      return humaniseSlug(token) || token;
    })
    .join(" ");

  // 4. `DStv DStv Padi` → `DStv Padi`.
  s = collapseRepeatedBrand(s);

  /*
   * 5. A title that is nothing but a shouted parenthetical — the `(FUNDING)` reported on card
   *    receipts — is an internal channel name, not a sentence. Unwrapped and given sentence
   *    casing. Scoped hard to a SINGLE all-caps word so no real title can fall in here.
   */
  const shouted = /^\(\s*([A-Z][A-Z_]*)\s*\)$/.exec(s.trim());
  if (shouted) {
    const word = shouted[1]!.replace(/_/g, " ").toLowerCase();
    s = word.charAt(0).toUpperCase() + word.slice(1);
  }

  s = tidy(s);

  /*
   * The floor. If every rule above conspired to empty the title — a title that was ONLY an
   * identifier clause, say — the original is better than a blank row. A title that cannot be
   * cleaned must survive intact.
   */
  return s || original;
}

/**
 * Digits grouped in fours so they can be read aloud and checked against a bill:
 * `2488624255` → `2488 6242 55`.
 *
 * NOT masked and NOT truncated. This is the customer's own smartcard or meter on the customer's
 * own screen, and they need every digit of it — a masked meter number cannot be compared with the
 * one printed on the meter, which is the only reason they are looking.
 */
export function groupIdentifierDigits(raw: unknown): string {
  const d = text(raw).replace(/\D/g, "");
  if (!d) return "";
  return d.replace(/(.{4})/g, "$1 ").trim();
}

/**
 * The customer identifier as clean, labelled metadata: `Smartcard 2488 6242 55`,
 * `Meter 0121 5678 90`.
 *
 * Defensive on both arguments. An unknown `kind` yields the grouped digits with no label rather
 * than a guessed one, and a value with no digits in it comes back trimmed and unchanged — a
 * biller that starts issuing alphanumeric account references must still render, not vanish.
 *
 * @example
 * formatCustomerIdentifier("cable", "2488624255")       // "Smartcard 2488 6242 55"
 * formatCustomerIdentifier("electricity", "0121567890") // "Meter 0121 5678 90"
 * formatCustomerIdentifier("cable", null)               // ""
 */
export function formatCustomerIdentifier(kind: unknown, raw: unknown): string {
  const value = text(raw).trim();
  if (!value) return "";

  const label = IDENTIFIER_LABELS[text(kind).trim().toLowerCase()] ?? "";

  /*
   * Only regroup a value that is PURELY digits and separators.
   *
   * The first version grouped `groupIdentifierDigits(value) || value`, which turned the
   * alphanumeric reference `ABC-123-XY` into `123` — it kept the digits and silently threw the
   * letters away. Losing part of the number a customer is trying to check against their bill is
   * far worse than showing it ungrouped, so anything carrying a letter is passed through exactly
   * as written.
   */
  const shown = /^[\d\s.-]+$/.test(value) ? groupIdentifierDigits(value) || value : value;
  return label ? `${label} ${shown}` : shown;
}

/**
 * A whole line for a receipt or a subscription row: the cleaned title, then the identifier.
 *
 * Joined with a middle dot to match `describeSubscriptionBiller`'s existing electricity line, so
 * the two clients and the ledger note all read the same way. Returns whichever half exists when
 * only one does, and '' when neither does — never a stranded separator.
 *
 * @example
 * productLine("cable", "dstv dstv-padi-n4-400", "2488624255")
 * // "DStv Padi · Smartcard 2488 6242 55"
 */
export function productLine(kind: unknown, title: unknown, identifier: unknown): string {
  const left = sanitizeProductTitle(title);
  const right = formatCustomerIdentifier(kind, identifier);
  if (left && right) return `${left} · ${right}`;
  return left || right;
}
