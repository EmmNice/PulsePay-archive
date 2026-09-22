/**
 * The sellable gift-card catalogue: cached, scrubbed of the provider's name, and the authority on
 * what amount a purchase may ask for.
 *
 * Two jobs that have to happen in the same place.
 *
 * **Caching.** The provider's catalogue is several hundred products across two or three paged
 * requests. Fetching it per page view would put a multi-second provider round trip in front of a
 * screen a customer is looking at, and `suregifts.ts` deliberately does not cache — a cache with no
 * invalidation policy hidden inside a transport module is how a delisted product keeps being sold.
 * So the policy lives here, where it is visible and has a stated TTL.
 *
 * **Scrubbing.** This is a white label, and the catalogue is the one place the provider's own brand
 * arrives at runtime. `no-vendor-names-in-ui.test.ts` scans SOURCE, so it cannot catch a vendor name
 * that comes down the wire in a product called "SureGifts Generic Voucher" — that test would pass
 * while the name rendered on a customer's screen. The scrub is the runtime half of the same rule.
 */
import { catalogue as fetchCatalogue, isAmountAllowedForProduct, type SuregiftsProduct } from "../suregifts";

/** How long a fetched catalogue is trusted. Generous: a gift-card catalogue is not volatile. */
const TTL_MS = (() => {
  const raw = Number.parseInt(process.env.VOUCHER_CATALOGUE_TTL_MS ?? "", 10);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : 30 * 60_000;
})();

/**
 * A truncated catalogue gets a much shorter TTL rather than being rejected outright.
 *
 * `truncated` means pagination hit its page cap, so the list is real but incomplete. Refusing to serve
 * it would take the whole product down over a partial answer; caching it for the full TTL would hide a
 * missing merchant for half an hour. Serving it briefly is the middle, and the warning names it.
 */
const TRUNCATED_TTL_MS = 60_000;

/** The currency PulsePay sells in. A product priced in anything else is not sellable here. */
export const VOUCHER_CURRENCY = "NGN";

/** What a customer is shown. Note what is absent — see `redemptionDetails` below. */
export interface SellableVoucherProduct {
  code: string;
  name: string;
  description: string | null;
  imageUrl: string | null;
  currency: string;
  minValue: number | null;
  maxValue: number | null;
  denominations: number[];
  categories: string[];
  stores: string[];
}

interface CacheEntry {
  at: number;
  ttl: number;
  products: SellableVoucherProduct[];
  /** Kept alongside so the purchase path validates against the SAME snapshot the customer saw. */
  raw: Map<string, SuregiftsProduct>;
  truncated: boolean;
}

let cache: CacheEntry | null = null;
let inFlight: Promise<CacheEntry> | null = null;

/**
 * Tokens that must not reach a customer, and the reason each is here.
 *
 * Matched on word boundaries and as a bare substring for the domain, because a product name may
 * legitimately contain a merchant brand that happens to include a listed word — the risk of removing
 * too much is a product with a mangled name, which is visible and fixable, while the risk of removing
 * too little is the provider's name printed in the app.
 */
/**
 * ORDER IS LOAD-BEARING: longest match first.
 *
 * The domain pattern must run before the bare-word one. Reversed, `\bsure\s*gifts?\b` consumes the
 * "suregifts" inside "suregifts.com.ng" and leaves the orphan "com.ng" behind — which then renders to a
 * customer as a meaningless fragment, having passed a scrub that reported success. A test pins this.
 */
const VENDOR_TOKENS = [
  /sure\s*gifts?\.com(?:\.ng)?/gi,
  /sure\s*gifts?\.ng/gi,
  /\bsure\s*gifts?\b/gi,
];

/**
 * Remove the provider's brand from a runtime string.
 *
 * Returns `""` when nothing meaningful survives — "SureGifts Generic" scrubs to "Generic", which is
 * fine, but a product called only "SureGifts" scrubs to nothing, and a nameless product must be
 * DROPPED rather than shown with a blank or an invented label. Selling something we cannot name is
 * how a customer ends up with a receipt that says nothing.
 */
export function scrubVendorName(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  let out = value;
  for (const pattern of VENDOR_TOKENS) out = out.replace(pattern, " ");
  return out
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s\-–—:,.]+|[\s\-–—:,.]+$/g, "")
    .trim();
}

/** Numbers only, positive, de-duplicated, ascending — a denomination list a UI can render directly. */
function cleanDenominations(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  for (const d of raw) {
    if (typeof d === "number" && Number.isFinite(d) && d > 0) seen.add(d);
  }
  return [...seen].sort((a, b) => a - b);
}

function cleanStrings(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const s of raw) {
    if (typeof s !== "string") continue;
    const scrubbed = scrubVendorName(s);
    if (scrubbed) out.push(scrubbed);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Decide whether a provider product is sellable, and shape it for a customer.
 *
 * Returns `null` to drop it. Every drop reason is a case where showing the product would create a
 * purchase that cannot succeed or cannot be described honestly.
 */
export function toSellableProduct(p: SuregiftsProduct): SellableVoucherProduct | null {
  const code = typeof p.code === "string" ? p.code.trim() : "";
  if (!code) return null;

  const name = scrubVendorName(p.name);
  if (!name) return null;

  /*
   * Currency is a hard filter, not a display detail. The catalogue carries USD and GHS products, and
   * listing one in a naira app invites a ₦5,000 debit against a $5,000 voucher — see the currency
   * guard in `isAmountAllowedForProduct`, which is the second line of the same defence.
   */
  const currency = typeof p.currency === "string" ? p.currency.trim().toUpperCase() : "";
  if (currency !== VOUCHER_CURRENCY) return null;

  return {
    code,
    name,
    description: scrubVendorName(p.description) || null,
    imageUrl: typeof p.imageUrl === "string" && /^https:\/\//i.test(p.imageUrl) ? p.imageUrl : null,
    currency,
    minValue: typeof p.minValue === "number" && Number.isFinite(p.minValue) ? p.minValue : null,
    maxValue: typeof p.maxValue === "number" && Number.isFinite(p.maxValue) ? p.maxValue : null,
    denominations: cleanDenominations(p.denominations),
    categories: cleanStrings(p.categories, 8),
    stores: cleanStrings(p.stores, 25),
    /*
     * `redemptionDetails` is deliberately NOT forwarded.
     *
     * It is provider-authored prose that explains how to redeem on THEIR platform — it names their
     * website, their app and their support channels. Scrubbing a brand out of a sentence built around
     * it produces instructions that are wrong rather than merely anonymous, and wrong redemption
     * instructions on a bearer instrument is worse than none. Phase 4 gives admin a place to write
     * PulsePay-authored redemption copy per product; until then the field is omitted rather than
     * mangled.
     */
  };
}

async function load(): Promise<CacheEntry> {
  const { products, truncated } = await fetchCatalogue({ countryCode: "NG" });

  const sellable: SellableVoucherProduct[] = [];
  const raw = new Map<string, SuregiftsProduct>();
  for (const p of products) {
    const shaped = toSellableProduct(p);
    if (!shaped) continue;
    sellable.push(shaped);
    raw.set(shaped.code, p);
  }

  if (truncated) {
    console.warn(
      `[Vouchers] catalogue is TRUNCATED — ${sellable.length} sellable products cached for only ` +
        `${TRUNCATED_TTL_MS / 1000}s. Some merchants may be missing from the app.`,
    );
  }

  sellable.sort((a, b) => a.name.localeCompare(b.name));

  return {
    at: Date.now(),
    ttl: truncated ? TRUNCATED_TTL_MS : TTL_MS,
    products: sellable,
    raw,
    truncated,
  };
}

/**
 * The cached catalogue, refreshed on demand.
 *
 * Concurrent callers share one `inFlight` promise. Without that, the first page view after a TTL
 * expiry fans every simultaneous request out into its own multi-page provider fetch — a thundering
 * herd against a provider that rate-limits, caused by a cache that was working as designed.
 *
 * A refresh failure serves the STALE entry when one exists. A slightly old catalogue is materially
 * better than an empty screen: the worst case is a delisted product that fails at order time with
 * `27`/`28`, which is classified NO_ATTEMPT and refunds cleanly.
 */
export async function voucherCatalogue(opts: { force?: boolean } = {}): Promise<CacheEntry> {
  const fresh = cache && !opts.force && Date.now() - cache.at < cache.ttl;
  if (fresh && cache) return cache;

  if (inFlight) return inFlight;

  inFlight = load()
    .then((entry) => {
      cache = entry;
      return entry;
    })
    .catch((err: any) => {
      if (cache) {
        console.warn(
          `[Vouchers] catalogue refresh failed, serving a stale snapshot from ` +
            `${new Date(cache.at).toISOString()}: ${String(err?.message ?? err)}`,
        );
        return cache;
      }
      throw err;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}

/** The customer-facing list. */
export async function sellableVoucherProducts(): Promise<{
  products: SellableVoucherProduct[];
  truncated: boolean;
  refreshedAt: string;
}> {
  const entry = await voucherCatalogue();
  return {
    products: entry.products,
    truncated: entry.truncated,
    refreshedAt: new Date(entry.at).toISOString(),
  };
}

/**
 * Resolve a product code for a purchase, and validate the amount against it.
 *
 * Both halves together, on purpose. A caller that looked the product up and forgot to check the
 * amount would place an order that earns `statusCode` `10` after debiting a wallet, and the only
 * reason that is survivable is an automatic refund the customer still had to watch happen.
 */
export async function resolveVoucherPurchase(
  productCode: string,
  amount: number,
): Promise<
  | { ok: true; product: SellableVoucherProduct; amountVerified: boolean }
  | { ok: false; code: "PRODUCT_NOT_FOUND" | "AMOUNT_NOT_ALLOWED"; message: string }
> {
  const entry = await voucherCatalogue();
  const product = entry.products.find((p) => p.code === productCode);
  const raw = entry.raw.get(productCode);

  if (!product || !raw) {
    return {
      ok: false,
      code: "PRODUCT_NOT_FOUND",
      message: "That gift card is not available.",
    };
  }

  const verdict = isAmountAllowedForProduct(raw, amount, VOUCHER_CURRENCY);
  if (!verdict.ok) {
    /*
     * The reason string is operator-facing and names the provider's constraint vocabulary. The route
     * turns it into customer copy; it is NOT passed through verbatim.
     */
    return { ok: false, code: "AMOUNT_NOT_ALLOWED", message: verdict.reason };
  }

  return { ok: true, product, amountVerified: verdict.verified };
}

/** For tests and for the admin refresh. */
export function resetVoucherCatalogueCache(): void {
  cache = null;
  inFlight = null;
}
