import { catalogue as fetchCatalogue, isAmountAllowedForProduct, type SuregiftsProduct } from "../suregifts";

const TTL_MS = (() => {
  const raw = Number.parseInt(process.env.VOUCHER_CATALOGUE_TTL_MS ?? "", 10);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : 30 * 60_000;
})();

const TRUNCATED_TTL_MS = 60_000;

export const VOUCHER_CURRENCY = "NGN";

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
  raw: Map<string, SuregiftsProduct>;
  truncated: boolean;
}

let cache: CacheEntry | null = null;
let inFlight: Promise<CacheEntry> | null = null;

const VENDOR_TOKENS = [
  /sure\s*gifts?\.com(?:\.ng)?/gi,
  /sure\s*gifts?\.ng/gi,
  /\bsure\s*gifts?\b/gi,
];

export function scrubVendorName(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  let out = value;
  for (const pattern of VENDOR_TOKENS) out = out.replace(pattern, " ");
  return out
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s\-–—:,.]+|[\s\-–—:,.]+$/g, "")
    .trim();
}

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

export function toSellableProduct(p: SuregiftsProduct): SellableVoucherProduct | null {
  const code = typeof p.code === "string" ? p.code.trim() : "";
  if (!code) return null;

  const name = scrubVendorName(p.name);
  if (!name) return null;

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
    return { ok: false, code: "AMOUNT_NOT_ALLOWED", message: verdict.reason };
  }

  return { ok: true, product, amountVerified: verdict.verified };
}

export function resetVoucherCatalogueCache(): void {
  cache = null;
  inFlight = null;
}
