/**
 * The cable and electricity catalogue, from the provider that will actually vend it.
 *
 * ## Why this exists
 *
 * Cable packages and their prices were hardcoded in each client, and the two clients
 * disagreed with each other about nearly every figure:
 *
 *   | Package        | mobile  | web     |
 *   |----------------|---------|---------|
 *   | DSTV Premium   | ₦24,500 | ₦29,500 |
 *   | DSTV Compact   | ₦9,000  | ₦12,500 |
 *   | DSTV Yanga     | ₦2,950  | ₦4,200  |
 *   | Startimes Classic | ₦2,250 | ₦4,500 |
 *
 * Nothing validated either list against the provider, and nothing could: there was no
 * server-side catalogue. So at least one client was quoting a wrong price for every
 * package, and since the purchase route trusted the client's `amount` verbatim, the wrong
 * price was also the debited price. A customer paying ₦9,000 for a bouquet that costs
 * ₦12,500 has an underpaid subscription; the reverse is an overcharge. Both are the same
 * defect: nobody owned the number.
 *
 * ## Where the numbers come from now
 *
 * 9PSB's bills-payment API, which was already wired for the admin panel and never read by
 * anything customer-facing:
 *
 *   GET /billspayment/categories            → "Cable TV", "Electricity", …
 *   GET /billspayment/billers/{categoryId}  → DSTV, GOTV, Startimes
 *   GET /billspayment/fields/{billerId}     → fields; the select field's `items` carry
 *                                             `{ itemId, itemName, amount }` — the packages
 *
 * That last one is the catalogue. `amount` is optional and absent for products whose price
 * the customer enters (electricity), which is exactly the distinction the clients need in
 * order to know whether to render a package list or an amount box — see
 * `amountIsUserEntered`.
 *
 * ## Caching, and why it is persisted rather than only in memory
 *
 * A full refresh is `1 + 1 + N` sequential provider calls. That cannot happen per request,
 * so there is an in-memory TTL. But an in-memory cache is empty after every deploy, and
 * Railway deploys land while customers are mid-checkout — so a provider blip right after a
 * restart would leave the app with no packages at all.
 *
 * The last good catalogue is therefore also written to `bank_controls`, and read back when
 * the provider cannot be reached. It is the provider's own data, merely older, which is
 * strictly better than a hardcoded constant of unknown age.
 *
 * ## There is deliberately NO hardcoded fallback
 *
 * If the provider is unreachable AND nothing has ever been cached, this returns null and
 * the endpoint answers 503. That is the point of the change: a committed price list is
 * exactly what was wrong, and a "temporary" seed would become the thing everybody trusts.
 * A screen that says "packages unavailable, try again" is honest; a screen quoting ₦9,000
 * for a ₦12,500 bouquet is not.
 */
import { bankControls } from "@workspace/db";
import { DISCO_IDS } from "@workspace/nigeria";
import { eq } from "drizzle-orm";

import { db } from "./db.js";
import * as psbVas from "./psb-vas.js";

/** One purchasable package. `amount` is naira, from the provider. */
export interface CataloguePackage {
  /** Provider item id, sent back on purchase so the biller resolves the same product. */
  itemId: string;
  /** Stable slug, used as `planName` on the wire and as a React key. */
  planName: string;
  /** The provider's own display name, verbatim, e.g. "DStv Yanga - N6,000". */
  label: string;
  /**
   * The name to SHOW a customer: the provider's label with its redundant trailing price
   * removed, e.g. "DStv Yanga". See `packageDisplayName` for why the price is stripped only
   * when it demonstrably is the price.
   *
   * Optional on the type because catalogues persisted before this field existed do not carry
   * it; `getBillerCatalogue` backfills them on read, and clients fall back to `label`.
   */
  displayName?: string;
  /** Naira. */
  amount: number;
}

export interface CatalogueBiller {
  /** Provider biller id, for validation and vending. */
  billerId: string;
  /** The id the clients already use — `DSTV`, `GOTV`, `Startimes`, `IKEJA`. */
  id: string;
  /** The provider's display name. */
  name: string;
  /** Fixed-price packages. Empty when the customer enters the amount. */
  packages: CataloguePackage[];
  /**
   * True when this biller has no fixed prices and the customer types an amount —
   * electricity, and any cable biller the provider models that way. The clients branch on
   * this rather than on the product kind, so a provider that starts returning packages for
   * something needs no client change.
   */
  amountIsUserEntered: boolean;
  /** The provider's field name for the customer identifier — meter or smartcard number. */
  customerIdField: string | null;
}

export type CatalogueKind = "cable" | "electricity";

export interface BillerCatalogue {
  kind: CatalogueKind;
  billers: CatalogueBiller[];
  /** Where these figures came from, so a stale answer is visible rather than implied. */
  source: "provider" | "cache";
  fetchedAt: string;
}

/** The `bank_controls` key holding the last good catalogue. */
export const CATALOGUE_CACHE_KEY = "bills_catalogue_cache";

/**
 * How long an in-memory catalogue is reused.
 *
 * Six hours. Cable bouquet prices change a few times a year, announced in advance; the
 * cost of being six hours late on a price change is far smaller than the cost of three
 * provider round trips on every package list render. A price change can be picked up
 * sooner by restarting or by an admin refresh.
 */
const MEMORY_TTL_MS = 6 * 60 * 60 * 1000;

interface CacheEntry {
  catalogue: BillerCatalogue;
  expiresAt: number;
}
const memory = new Map<CatalogueKind, CacheEntry>();

/** Drop the in-memory cache. For tests and for an admin-triggered refresh. */
export function resetCatalogueCache(): void {
  memory.clear();
}

/**
 * Match a provider category name to a kind.
 *
 * Loose matching on purpose: 9PSB has called the cable category "Cable TV", "CableTv" and
 * "Pay TV" across environments, and a category we fail to recognise means an empty
 * catalogue rather than a wrong one — so a generous matcher is the safe direction.
 */
function categoryMatches(kind: CatalogueKind, name: string): boolean {
  const n = name.toLowerCase();
  if (kind === "cable") return /cable|\btv\b|pay\s?tv|decoder/.test(n);
  return /electric|power|disco|energy/.test(n);
}

/**
 * The customer-facing name for a package.
 *
 * ## The problem
 *
 * 9PSB's `itemName` carries the price inside the name: `"DStv Compact + Showmax – N20,750"`,
 * `"DStv Yanga - N6,000"`. Two things went wrong with that.
 *
 * The checkout sheet showed `planName` — the SLUG — rather than the label, so a customer
 * reviewing a ₦20,750 payment read `Product: DStv · dstv-compact-showmax-n20-750` and
 * `Package: dstv-compact-showmax-n20-...`. A database key, on the last screen before a debit.
 *
 * And where the label WAS used, the price appeared twice: the package list showed
 * "DStv Yanga - N6,000" with "₦6,000" underneath it, and the review sheet would have put the
 * same figure in the name, in "Package price" and in "Total payable".
 *
 * ## Why the price is stripped only when it IS the price
 *
 * A regex that removes any trailing number would mangle a bouquet legitimately named with
 * one — "StarTimes Nova 1", "GOtv Max 2". So the trailing figure is parsed and compared with
 * the package's actual amount, and removed only when they match. That makes the strip provable
 * per package rather than a guess about naming conventions across three providers.
 *
 * Anything unrecognised is returned unchanged. A name we cannot confidently tidy is still a
 * name the customer can read; a name we mangle is not.
 */
export function packageDisplayName(label: string, amount: number): string {
  const name = String(label ?? "").trim();
  if (!name) return name;

  /*
   * A trailing price: an optional separator, an optional currency marker, then the digits.
   * `N` covers 9PSB's ASCII spelling, `₦` the real symbol, `NGN` the code.
   */
  const match = name.match(/^(.*?)[\s]*[-–—|:,]?[\s]*(?:₦|NGN|N)?\s?([\d][\d,]*(?:\.\d+)?)\s*$/i);
  if (!match) return name;

  const [, head, digits] = match;
  const trailing = Number.parseFloat(digits.replace(/,/g, ""));
  if (!Number.isFinite(trailing)) return name;

  // The decisive test: the number at the end has to be this package's price.
  if (Math.round(trailing) !== Math.round(amount)) return name;

  /*
   * Trailing separators left behind by the strip ("DStv Yanga -" → "DStv Yanga"), but NOT a
   * trailing "+": "DStv Compact + Showmax" keeps its plus because it joins two real products.
   */
  const cleaned = head.replace(/[\s]*[-–—|:,]+\s*$/, "").trim();

  // Never return an empty name. A package called only by its price keeps its label.
  return cleaned || name;
}

/** A stable slug for a provider item name. */
export function slugifyPlanName(itemName: string): string {
  return itemName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The client-facing biller id for a provider biller name.
 *
 * The clients, the `planName`s already in the ledger, and the zod enum on
 * `POST /api/cable/pay` all speak `DSTV` / `GOTV` / `Startimes`. The provider says things
 * like "DSTV Subscription". Mapping here keeps that contract stable, so this change needs
 * no migration of historic transaction descriptions and no client enum change.
 */
export function clientBillerId(kind: CatalogueKind, providerName: string): string | null {
  const n = providerName.toLowerCase();
  if (kind === "cable") {
    if (n.includes("dstv") || n.includes("multichoice")) return "DSTV";
    if (n.includes("gotv")) return "GOTV";
    if (n.includes("startime") || n.includes("star times")) return "Startimes";
    return null;
  }
  /*
   * Electricity discos are matched by the client ids already used in `DISCO_ID_TUPLE`.
   * Returning the provider's own name when nothing matches would put an id on the wire
   * that the purchase route's zod enum rejects, so an unrecognised disco is dropped
   * instead — a missing disco is visible, a disco that 400s on payment is not.
   */
  /*
   * ── EVERY ABBREVIATION IS WORD-BOUNDED, AND THAT IS NOT COSMETIC ───────────
   *
   * Two of these were substrings of another disco's abbreviation, so an unbounded match sent a
   * payment to the wrong distributor — which is worse than not matching at all, because the money
   * actually leaves and lands on a real meter somewhere else.
   *
   *   • `aedc` is inside `KAEDCO` — Kaduna's own abbreviation. `/abuja|aedc/` tested BEFORE the
   *     Kaduna pattern, so "KAEDCO" resolved to **AEDC (Abuja)**. And `fetchFromProvider` keeps the
   *     FIRST biller per client id, so whichever of the two 9PSB happened to return first took the
   *     AEDC slot: with Kaduna first, every Abuja electricity payment would have been sent to
   *     9PSB's Kaduna biller id.
   *   • `bedc` is inside `IBEDC` — Ibadan. `/benin|bedc/` matches "IBEDC" happily; it was masked
   *     only by `/ibadan|ibedc/` appearing one line earlier. A reorder, or an alphabetical tidy-up,
   *     would silently have pointed Ibadan at Benin.
   *
   * Bounding all of them removes the order dependency entirely, so this list can be reordered or
   * extended without thinking about collisions. `disco name collisions` in
   * biller-catalogue.test.ts asserts no provider name can match two patterns, which is the property
   * that was actually violated rather than the two instances of it.
   *
   * The full names need no bounding: "abuja", "benin", "ibadan" are not substrings of each other.
   */
  /*
   * ── EVERY NAME 9PSB ACTUALLY SENDS, INCLUDING THE ABBREVIATED ONES ────────
   *
   * Measured 2026-09-14 against their live sandbox. `GET /billspayment/billers/1` returns eleven
   * electricity billers, and it names them by ABBREVIATION, not by city:
   *
   *   BP-IKEJA  "IKEDC"    BP-EKO    "EKEDC"   BP-IBADAN "IEDC"    BP-KADUNA "KEDC"
   *   BP-ABUJA  "AEDC"     BP-ENUGU  "EEDC"    BP-PH     "PHED"    BP-KANO   "KEDCO"
   *   BP-BENIN  "BEDC"     BP-JOS    "JEDC"    BP-YOLA   "YEDC"
   *
   * `/ikeja/` does not match "IKEDC". Neither did `/\beko\b/` match "EKEDC", nor `/\bibedc\b/`
   * match "IEDC". So the three biggest discos we sell were DROPPED from 9PSB's catalogue on every
   * refresh, and because a dropped biller is indistinguishable from a provider that does not carry
   * the product, electricity for Ikeja, Eko and Ibadan could only ever be served by the fallback.
   *
   * That is what made electricity a single-provider product, which is what made the 14 September
   * outage possible: two declines shunned the only provider that could vend, and the next customer
   * was refunded with "no eligible provider". It also wasted weeks on the belief that 9PSB had no
   * electricity test data — their sandbox vends Ikeja perfectly, prepaid and postpaid, with a token.
   *
   * Every pattern below is bounded, and `disco name collisions` in biller-catalogue.test.ts asserts
   * no provider name resolves to two ids. Two near-misses worth knowing about when editing:
   *   • `\bkedc\b` (Kaduna) must NOT match "KEDCO" (Kano). The trailing \b stops it, because "o" is
   *     a word character.
   *   • `\biedc\b` (Ibadan) must NOT match inside "IKEDC" or "BEDC". It does not — "iedc" is not a
   *     substring of either — but this is exactly the shape of the AEDC/Kaduna collision this list
   *     already carries a warning about.
   */
  const map: Array<[RegExp, string]> = [
    [/ikeja|\bikedc\b/, "IKEJA"],
    [/\beko\b|\bekedc\b/, "EKO"],
    [/abuja|\baedc\b/, "AEDC"],
    [/port\s?harcourt|\bphed\b/, "PHED"],
    [/kano|\bkedco\b/, "KANO"],
    [/enugu|\beedc\b/, "ENUGU"],
    [/ibadan|\bibedc\b|\biedc\b/, "IBEDC"],
    [/benin|\bbedc\b/, "BEDC"],
    /*
     * Jos and Kaduna: 9PSB publishes them and PulsePay does not sell them.
     *
     * Kept as patterns rather than deleted, because they are how these two provider names are
     * recognised the day someone adds them to the shared DISCOS list — at which point they start
     * resolving on their own, with no edit here.
     *
     * Until then `isSellableDisco` below drops them, and that guard is the point. These two used to
     * be returned like any other id, which contradicted this function's own reasoning three lines
     * up: "Returning the provider's own name when nothing matches would put an id on the wire that
     * the purchase route's zod enum rejects". JOS and KADUNA are exactly such ids. They are absent
     * from `DISCO_ID_TUPLE`, so the catalogue advertised two discos to the apps that
     * `POST /api/electricity/pay` would refuse with a 400 — a customer in Jos could pick their own
     * distributor from the list and be told it was invalid.
     */
    [/\bjos\b|\bjedc\b/, "JOS"],
    [/kaduna|\bkaedco\b|\bkedc\b/, "KADUNA"],
    /*
     * Yola, same treatment: 9PSB publishes "YEDC" and PulsePay does not sell it, so `isSellableDisco`
     * drops it. Named anyway, so the day it is added to the shared DISCOS list it resolves with no
     * edit here — and so that a future reader does not have to re-measure their biller list to find
     * out what the eleventh name was.
     */
    [/yola|\byedc\b/, "YOLA"],
  ];
  for (const [pattern, id] of map) if (pattern.test(n)) return isSellableDisco(id) ? id : null;
  return null;
}

/**
 * Whether a resolved disco id is one the payment route will actually accept.
 *
 * Checked against `DISCO_IDS` from `@workspace/nigeria` — the same list `DISCO_ID_TUPLE` builds the
 * route's zod enum from, and the same list both apps render their tiles from. So the catalogue cannot
 * offer a disco the purchase would reject: one source, three consumers.
 *
 * Deriving it rather than hardcoding a second list is the same lesson the VTpass serviceID table
 * taught — a table maintained beside the thing it must agree with drifts from it, silently.
 */
function isSellableDisco(id: string): boolean {
  return (DISCO_IDS as readonly string[]).includes(id);
}

/**
 * Turn one biller's field list into packages.
 *
 * Exported for tests: this is where a provider response shape becomes a price, and it is
 * the function most likely to break when 9PSB changes a field name.
 */
export function packagesFromFields(fields: psbVas.PsbBillerField[]): {
  packages: CataloguePackage[];
  amountIsUserEntered: boolean;
  customerIdField: string | null;
} {
  const selectField = fields.find((f) => f.isSelectData === "Y" && Array.isArray(f.items));
  const customerIdField =
    fields.find((f) => /customer|meter|smartcard|iuc|account/i.test(f.fieldName))?.fieldName ??
    null;

  const packages: CataloguePackage[] = [];
  for (const item of selectField?.items ?? []) {
    /*
     * Items WITHOUT an amount are skipped rather than defaulted to zero.
     *
     * A ₦0 package would render as free and debit nothing. 9PSB omits `amount` on
     * selection fields whose price the customer supplies — prepaid/postpaid meter type,
     * for instance — so an amount-less item is a category, not a product.
     */
    const raw = item.amount;
    if (raw === undefined || raw === null || String(raw).trim() === "") continue;
    const amount = Number.parseFloat(String(raw));
    if (!Number.isFinite(amount) || amount <= 0) continue;

    const label = String(item.itemName ?? "").trim();
    if (!label) continue;

    packages.push({
      itemId: String(item.itemId ?? ""),
      /*
       * The slug is still derived from the VERBATIM label, not from `displayName`. It is the
       * wire value and the key used to look a package back up in `resolveCataloguePrice`, and
       * it also appears in historic ledger rows — deriving it from a name we now tidy would
       * silently stop matching every transaction already recorded.
       */
      planName: slugifyPlanName(label),
      label,
      displayName: packageDisplayName(label, amount),
      amount,
    });
  }

  /*
   * Sorted by price. The providers return an arbitrary order, and a price list that is not
   * monotonic reads as unsorted rather than as a considered arrangement.
   */
  packages.sort((a, b) => a.amount - b.amount);

  return { packages, amountIsUserEntered: packages.length === 0, customerIdField };
}

/** Fetch a live catalogue from the provider. Throws if the provider cannot be reached. */
async function fetchFromProvider(kind: CatalogueKind): Promise<BillerCatalogue> {
  const categories = await psbVas.getCategories();
  const category = categories.find((c) => categoryMatches(kind, c.name ?? ""));
  if (!category) {
    throw new Error(`no provider category matched kind=${kind}`);
  }

  const providerBillers = await psbVas.getCategoryBillers(category.id);
  const billers: CatalogueBiller[] = [];

  for (const biller of providerBillers) {
    const id = clientBillerId(kind, biller.name ?? "");
    // Unrecognised billers are dropped — see `clientBillerId`.
    if (!id) continue;
    // Two provider rows mapping to one client id (e.g. "DSTV" and "DSTV Subscription"):
    // keep the first, so the list cannot contain the same biller twice.
    if (billers.some((b) => b.id === id)) continue;

    let fields: psbVas.PsbBillerField[] = [];
    try {
      fields = await psbVas.getBillerFields(biller.id);
    } catch (err: any) {
      /*
       * One biller failing must not lose the others. A catalogue with DSTV and GOTV is
       * usable; refusing the whole list because Startimes timed out is not.
       */
      console.warn(`[BillerCatalogue] fields failed for ${biller.name}: ${err?.message}`);
      continue;
    }

    const { packages, amountIsUserEntered, customerIdField } = packagesFromFields(fields);
    billers.push({
      billerId: biller.id,
      id,
      name: biller.name ?? id,
      packages,
      amountIsUserEntered,
      customerIdField,
    });
  }

  if (billers.length === 0) {
    // An empty catalogue is not a valid answer to cache — it would poison the fallback.
    throw new Error(`provider returned no usable billers for kind=${kind}`);
  }

  return { kind, billers, source: "provider", fetchedAt: new Date().toISOString() };
}

type PersistedCache = Partial<Record<CatalogueKind, BillerCatalogue>>;

async function readPersisted(): Promise<PersistedCache> {
  try {
    const [row] = await db
      .select({ value: bankControls.value })
      .from(bankControls)
      .where(eq(bankControls.key, CATALOGUE_CACHE_KEY));
    if (!row?.value) return {};
    const parsed = JSON.parse(row.value) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as PersistedCache;
  } catch (err: any) {
    console.warn(`[BillerCatalogue] could not read ${CATALOGUE_CACHE_KEY}: ${err?.message}`);
    return {};
  }
}

async function writePersisted(kind: CatalogueKind, catalogue: BillerCatalogue): Promise<void> {
  try {
    const existing = await readPersisted();
    const next = { ...existing, [kind]: catalogue };
    const value = JSON.stringify(next);
    await db
      .insert(bankControls)
      .values({ key: CATALOGUE_CACHE_KEY, value })
      .onConflictDoUpdate({ target: bankControls.key, set: { value, updatedAt: new Date() } });
  } catch (err: any) {
    // Best-effort: a catalogue we could not persist still serves this process.
    console.warn(`[BillerCatalogue] could not persist ${kind}: ${err?.message}`);
  }
}

/**
 * Backfill `displayName` on a catalogue read from the persisted cache.
 *
 * `bank_controls` holds catalogues serialised before this field existed, and that cache is
 * only replaced when the provider is reachable — so a deploy during a provider outage would
 * otherwise serve slug-free labels with the price still doubled up in them. Derived, never
 * stored-authoritative, so recomputing on read costs nothing and cannot drift.
 */
function withDisplayNames(catalogue: BillerCatalogue): BillerCatalogue {
  return {
    ...catalogue,
    billers: catalogue.billers.map((biller) => ({
      ...biller,
      packages: (biller.packages ?? []).map((pkg) => ({
        ...pkg,
        displayName: pkg.displayName ?? packageDisplayName(pkg.label, pkg.amount),
      })),
    })),
  };
}

/**
 * The catalogue for one kind, or null when it cannot be established at all.
 *
 * Null is a real answer and callers must handle it — see the note above about there being
 * no hardcoded fallback.
 */
export async function getBillerCatalogue(
  kind: CatalogueKind,
  opts: { force?: boolean } = {},
): Promise<BillerCatalogue | null> {
  const cached = memory.get(kind);
  if (!opts.force && cached && cached.expiresAt > Date.now()) return cached.catalogue;

  try {
    const fresh = await fetchFromProvider(kind);
    memory.set(kind, { catalogue: fresh, expiresAt: Date.now() + MEMORY_TTL_MS });
    void writePersisted(kind, fresh);
    return fresh;
  } catch (err: any) {
    console.warn(`[BillerCatalogue] provider fetch failed for ${kind}: ${err?.message}`);
  }

  /*
   * Provider unreachable. Serve the last good catalogue, labelled as cached so a client can
   * say so if it wants to. Not written back into the memory TTL, so the next request tries
   * the provider again rather than pinning a stale answer for six hours.
   */
  const persisted = await readPersisted();
  const fallback = persisted[kind];
  if (fallback && Array.isArray(fallback.billers) && fallback.billers.length > 0) {
    return withDisplayNames({ ...fallback, kind, source: "cache" });
  }

  return null;
}

/**
 * The provider's price for one package, for the purchase route to charge.
 *
 * ## Why the server resolves the price instead of trusting the client
 *
 * `POST /api/cable/pay` took `amount` from the request body and debited it. The zod schema
 * required the field, nothing cross-checked it against `planName`, and the two clients
 * disagreed about every price — so the debited amount was whichever number the client
 * happened to hold. This is the same hole that was already closed for `/api/data/topup`,
 * whose schema comment says `amount` is "Optional, and IGNORED by the server … It was also
 * the pricing hole".
 *
 * Returns null when the catalogue cannot price the package, and the caller decides. It
 * deliberately does not throw: an unpriceable package must not take down a purchase path
 * that worked yesterday, and the caller has more context about what to do.
 */
export async function resolveCataloguePrice(
  kind: CatalogueKind,
  billerId: string,
  planName: string,
): Promise<{ amount: number; label: string; itemId: string } | null> {
  const catalogue = await getBillerCatalogue(kind);
  if (!catalogue) return null;

  const biller = catalogue.billers.find((b) => b.id.toLowerCase() === billerId.toLowerCase());
  if (!biller || biller.packages.length === 0) return null;

  const wanted = slugifyPlanName(planName);
  const hit =
    biller.packages.find((p) => p.planName === wanted) ??
    // Historic ledger entries use short names like `compact`; a provider label of
    // "DSTV Compact" slugs to `dstv-compact`, so also match on a contained segment.
    biller.packages.find((p) => p.planName.split("-").includes(wanted));
  if (!hit) return null;

  return { amount: hit.amount, label: hit.label, itemId: hit.itemId };
}


/**
 * The PROVIDER's biller id for a client biller id — `DSTV` → `CW-DSTV`.
 *
 * ## The gap this closes
 *
 * Cable could be priced but never vended, and the two halves disagreed about where the biller
 * id comes from.
 *
 * `resolveCataloguePrice` above prices the purchase from this catalogue, which is fetched from
 * 9PSB itself and already carries `billerId` on every biller. But `psb-bills.resolveBillerId`
 * read only the admin product map in `bank_controls`, keyed by the FULL product key —
 * `cable["DSTV:compe36"]`. So an operator had to hand-map every bouquet of every cable biller,
 * with slugs matching exactly, before a single cable payment could vend. Nobody had, so every
 * cable purchase priced correctly from 9PSB, debited the customer, then answered `unconfigured`
 * as though 9PSB did not sell cable at all.
 *
 * Measured against the live 9PSB sandbox on 2026-09-07: category `4 = CABLE TV`, billers
 * `CW-DSTV`, `CW-GOTV`, `CW-STARTIMES`, and 71 priced bouquets under DSTV. The information was
 * there the whole time; only the vend path could not see it.
 *
 * ## Why looking it up here is safe
 *
 * A biller id names the BILLER, not the package — it is a pure function of the provider half of
 * the product key, so there is nothing package-specific to get wrong. The dangerous part of a
 * cable vend is the bouquet, and that is unaffected: `resolveBillsItemId` still selects it by
 * matching 9PSB's published price against what the customer was actually debited, and still
 * answers `unconfigured` when nothing matches within tolerance.
 *
 * Deriving it from the same catalogue that set the price is also what makes the two agree by
 * construction. The admin map keeps priority, so an operator override still wins.
 */
export async function catalogueBillerId(
  kind: CatalogueKind,
  productKey: string,
): Promise<string | null> {
  const catalogue = await getBillerCatalogue(kind);
  if (!catalogue) return null;
  return billerIdFromCatalogue(catalogue.billers, productKey);
}

/**
 * The selection rule behind `catalogueBillerId`, without the fetch.
 *
 * Exported for testing without a network or a database: this decides which biller a
 * customer's money is sent to, so it is asserted directly rather than through a mocked
 * HTTP client.
 *
 * Note this resolves a BILLER, not a package. Package selection is never inferred — it comes from
 * the bill catalogue's provider mapping (see psb-bills/vtpass-bills), because PulsePay's retail
 * price is independent of every provider's and so cannot identify a bouquet.
 */
export function billerIdFromCatalogue(
  billers: readonly Pick<CatalogueBiller, "id" | "billerId">[],
  productKey: string,
): string | null {
  // `productKey` is `${biller}:${plan}` for cable and `${disco}:${type}` for electricity.
  // Only the first half names the biller — a biller id never varies by package.
  const billerHalf = String(productKey ?? "").split(":")[0]?.trim();
  if (!billerHalf) return null;

  const biller = billers.find((b) => b.id.toLowerCase() === billerHalf.toLowerCase());
  const id = biller?.billerId;
  return id && String(id).trim() ? String(id).trim() : null;
}
