/**
 * Resolution: PulsePay catalogue → provider catalogue → an honest refusal.
 *
 * ## The two entry points, and why they are different functions
 *
 * `resolveStorefront(kind)` answers "what should the customer see?". It is allowed to succeed with
 * missing prices, because a bouquet list with "price unavailable" is useful and an empty screen is
 * not. That tolerance is the reason for owning a catalogue at all.
 *
 * `resolveVend(...)` answers "may we take this customer's money, and with what provider code?". It
 * is allowed to succeed only when every question has a definite answer. Sharing one function
 * between the two would mean one of them was wrong: either the storefront would go blank on a price
 * outage, or a vend would proceed without a price.
 *
 * ## Precedence, exactly
 *
 *   1. PulsePay has an ACTIVE biller row      → its presentation wins; it is shown.
 *   2. PulsePay has an INACTIVE/archived row  → it is hidden, whatever the provider offers.
 *   3. PulsePay has NO row for it             → the provider's biller passes through unchanged.
 *
 * and within a shown biller:
 *
 *   4. PulsePay has products configured       → ONLY those, in PulsePay's order and naming.
 *   5. PulsePay has none configured           → the provider's packages pass through unchanged.
 *
 * ## Why (3) and (5) are pass-through rather than "hide what we have not configured"
 *
 * This is the decision worth arguing with, so it is stated rather than buried. Strict mode — show
 * nothing that is not configured — is the tidier model and it is wrong to switch on by default:
 * turning it on would empty the cable screen on the deploy that introduced this table, for every
 * customer, until an operator had typed in forty bouquets. Pass-through means the feature ships as a
 * no-op and an operator takes over one biller at a time, which is also how they find out whether
 * their configuration is right.
 *
 * Hiding a specific product is a first-class action — configure it and disable it. What is
 * deliberately NOT possible is hiding something by silence.
 */
import { getBillerCatalogue, slugifyPlanName, type BillerCatalogue, type CatalogueBiller } from "../billerCatalogue.js";
import { legacyVendMapping } from "./legacyBridge.js";
import {
  activeBillers,
  allBillerPublicIds,
  billerByPublicId,
  categoryByKey,
  mappingsForVend,
  productByPublicId,
  productsForBillers,
  type BillCatalogueProduct,
} from "./repository.js";
import {
  VEND_REFUSAL_MESSAGE,
  type BillCategoryKey,
  type Storefront,
  type StorefrontBiller,
  type StorefrontProduct,
  type VendResolution,
} from "./types.js";

/**
 * How far the live price may sit from the price the customer was shown before we refuse.
 *
 * One naira. Not zero, because provider catalogues occasionally re-serve the same figure with a
 * different rounding, and refusing a purchase over a rounding artefact would be its own defect. Not
 * larger, because anything beyond that is a real price change and the customer has to be told
 * rather than charged.
 */
export const PRICE_DRIFT_TOLERANCE_NGN = 1;

/**
 * PulsePay's retail price for a product, or null when it has not been priced.
 *
 * `numeric` columns come back as strings, and a malformed or non-positive value is treated as UNSET
 * rather than coerced: `Number("")` is 0, and a product silently priced at ₦0 would be given away.
 */
function retailPriceOf(product: { retailAmount: string | null }): number | null {
  if (product.retailAmount === null) return null;
  const n = Number.parseFloat(String(product.retailAmount));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function refuse(reason: Parameters<typeof messageFor>[0], currentAmount?: number): VendResolution {
  return { ok: false, reason, message: messageFor(reason), ...(currentAmount !== undefined ? { currentAmount } : {}) };
}

function messageFor(reason: keyof typeof VEND_REFUSAL_MESSAGE): string {
  return VEND_REFUSAL_MESSAGE[reason];
}

/** The provider biller whose id matches, case-insensitively. */
function providerBillerFor(catalogue: BillerCatalogue | null, publicId: string): CatalogueBiller | null {
  if (!catalogue) return null;
  return catalogue.billers.find((b) => b.id.toLowerCase() === publicId.toLowerCase()) ?? null;
}

/**
 * The provider package matching a PulsePay product.
 *
 * Matched on the slug, with the same contained-segment fallback `resolveCataloguePrice` uses, because
 * historic ledger rows carry short names like `compact` where the provider now publishes
 * `compact-plus-showmax`. Dropping that fallback would make old subscriptions unpriceable.
 */
function providerPackageFor(biller: CatalogueBiller | null, productPublicId: string) {
  if (!biller) return null;
  const wanted = slugifyPlanName(productPublicId);
  return (
    biller.packages.find((p) => p.planName === wanted) ??
    biller.packages.find((p) => p.planName.split("-").includes(wanted)) ??
    null
  );
}

/* ── Storefront ─────────────────────────────────────────────────────────────── */

export async function resolveStorefront(kind: BillCategoryKey): Promise<Storefront> {
  /*
   * Both reads started together and neither allowed to fail the other.
   *
   * Our catalogue is a local query and the provider's is a network call with a 6-hour cache; running
   * them in series would add the provider's latency to a page that can render without it. Each is
   * caught independently so a provider outage produces `price: "unavailable"` rather than an
   * exception, and an unreachable database produces `display: "unavailable"` rather than a page of
   * provider data we have not been allowed to filter.
   */
  const [ours, theirs] = await Promise.all([
    loadOurs(kind).catch((err) => {
      console.error(`[BillCatalogue] our catalogue read failed for ${kind}: ${err?.message ?? err}`);
      return null;
    }),
    getBillerCatalogue(kind).catch((err) => {
      console.warn(`[BillCatalogue] provider catalogue read failed for ${kind}: ${err?.message ?? err}`);
      return null;
    }),
  ]);

  const fetchedAt = theirs?.fetchedAt ?? new Date().toISOString();
  const price = theirs ? "ok" : "unavailable";
  const priceSource = theirs?.source ?? "none";

  /*
   * Our catalogue is unreadable. Fall back to the provider's, unfiltered.
   *
   * Deliberate, and the alternative is worse: refusing to render because our own presentation layer
   * is down would take bill payments offline for a reason the customer has no stake in. The cost is
   * that a product an operator hid could reappear during a database outage — a merchandising
   * decision briefly not honoured, against the whole product being unusable. Logged as an error
   * above because it should never be routine.
   */
  if (!ours) {
    return {
      category: null,
      billers: theirs ? theirs.billers.map(passThroughBiller) : [],
      display: theirs ? "ok" : "unavailable",
      price,
      priceSource,
      fetchedAt,
    };
  }

  const shown: StorefrontBiller[] = [];

  for (const biller of ours.billers) {
    const providerBiller = providerBillerFor(theirs, biller.publicId);
    const configured = ours.products.get(biller.id) ?? [];
    const active = configured.filter((p) => p.isActive);

    shown.push({
      publicId: biller.publicId,
      displayName: biller.displayName,
      description: biller.description,
      hint: biller.hint,
      customerIdLabel: biller.customerIdLabel,
      amountIsUserEntered: biller.amountIsUserEntered,
      isFeatured: biller.isFeatured,
      managed: true,
      products: biller.amountIsUserEntered
        ? /* Electricity: the customer names the amount, so a package list would be fiction. */
          []
        : configured.length > 0
          ? active.map((product) => managedProduct(product, providerBiller, theirs !== null))
          : (providerBiller?.packages ?? []).map(passThroughProduct(theirs !== null)),
    });
  }

  /*
   * Providers we have not configured, appended after everything we have.
   *
   * After, not interleaved, because `sort_order` is ours and a provider biller has no position in
   * it. Putting an unconfigured biller in the middle of a curated list would make the ordering look
   * broken rather than partial.
   */
  if (theirs) {
    for (const providerBiller of theirs.billers) {
      /* `known`, not the rendered list — see `loadOurs`. A disabled biller must stay hidden. */
      if (ours.known.has(providerBiller.id.toLowerCase())) continue;
      shown.push(passThroughBiller(providerBiller));
    }
  }

  return {
    category: ours.category
      ? {
          key: kind,
          label: ours.category.label,
          description: ours.category.description,
          icon: ours.category.icon,
        }
      : null,
    billers: shown,
    display: "ok",
    price,
    priceSource,
    fetchedAt,
  };
}

async function loadOurs(kind: BillCategoryKey) {
  const category = await categoryByKey(kind);
  if (!category || !category.isActive) return null;
  const billers = await activeBillers(category.id);
  const products = await productsForBillers(billers.map((b) => b.id));

  /*
   * Every public id we have a row for, in ANY state — active, disabled or archived.
   *
   * This is what suppresses pass-through, and it is separate from `billers` for a reason a test
   * caught: `activeBillers` excludes a disabled row, so using it to decide what the provider may add
   * back meant a biller an operator had switched OFF reappeared from the provider catalogue,
   * unmanaged and with its packages unfiltered. The merchandising decision was being honoured by the
   * loop that renders and undone by the loop that appends.
   *
   * Archived rows suppress too. Archiving is how an operator says "we do not offer this"; the provider
   * continuing to sell it is not a reason to override that. Re-offering means un-archiving, not
   * waiting for the provider to reintroduce it.
   */
  const known = new Set(
    (await allBillerPublicIds(category.id)).map((id) => id.toLowerCase()),
  );

  return { category, billers, products, known };
}

/** A PulsePay-configured product, priced from the provider. */
function managedProduct(
  product: BillCatalogueProduct,
  providerBiller: CatalogueBiller | null,
  priceKnown: boolean,
): StorefrontProduct {
  const pkg = providerPackageFor(providerBiller, product.publicId);
  const retail = retailPriceOf(product);

  /*
   * Four distinct outcomes, and conflating any two of them misleads somebody:
   *
   *   • no retail price            → RETAIL_PRICE_UNSET. OURS is missing. Only an operator can fix
   *                                 it, and it is checked FIRST because it does not depend on a
   *                                 provider being reachable — an unpriced product is unsellable
   *                                 whether or not their catalogue answers.
   *   • no provider catalogue      → PRICE_UNAVAILABLE. Ours exists, theirs is down. Try later.
   *   • catalogue but no package   → PRODUCT_WITHDRAWN. They have stopped selling it. An operator
   *                                 needs to know; "try later" would be a lie.
   *   • priced and present         → purchasable, at OUR price.
   */
  const reason = retail === null
    ? "RETAIL_PRICE_UNSET"
    : !priceKnown
      ? "PRICE_UNAVAILABLE"
      : pkg
        ? null
        : "PRODUCT_WITHDRAWN";

  return {
    publicId: product.publicId,
    displayName: product.displayName,
    description: product.description,
    isFeatured: product.isFeatured,
    /*
     * OUR price, never the provider's. Quoting `pkg.amount` here is what made the customer's price
     * depend on which provider happened to be primary.
     *
     * Null unless it is actually buyable: `amount` is typed `number` on both clients and drives the
     * purchase request, so a figure attached to something that cannot be sold is an invitation to
     * try. The reason field carries the explanation instead.
     */
    amount: reason === null ? retail : null,
    purchasable: reason === null,
    unavailableReason: reason,
    managed: true,
  };
}

/**
 * A package the provider sells that PulsePay has not adopted.
 *
 * Still LISTED — an operator needs to see what exists in order to adopt and price it, and hiding it
 * would make the admin screen's "configured: false" the only way to discover a new bouquet.
 *
 * But NOT PURCHASABLE, because PulsePay has no price for it. This is the rule that stops a product
 * going live at a provider-derived price: the provider publishing a bouquet is not a decision to
 * sell it, and adopting it with a retail price is.
 */
function passThroughProduct(_priceKnown: boolean) {
  return (pkg: CatalogueBiller["packages"][number]): StorefrontProduct => ({
    publicId: pkg.planName,
    /* The provider's own price-stripped label, matching what the clients already render. */
    displayName: pkg.displayName?.trim() || pkg.label?.trim() || pkg.planName,
    description: null,
    isFeatured: false,
    amount: null,
    purchasable: false,
    unavailableReason: "RETAIL_PRICE_UNSET",
    managed: false,
  });
}

function passThroughBiller(biller: CatalogueBiller): StorefrontBiller {
  return {
    publicId: biller.id,
    displayName: biller.name,
    description: null,
    hint: null,
    /*
     * The provider's field name is the closest thing to a label we have for an unconfigured biller.
     * It is a provider identifier rather than customer copy, so it is only a fallback — configuring
     * the biller is how it gets a real one.
     */
    customerIdLabel: biller.customerIdField ?? null,
    amountIsUserEntered: biller.amountIsUserEntered,
    isFeatured: false,
    managed: false,
    products: biller.packages.map(passThroughProduct(true)),
  };
}

/* ── Vend ───────────────────────────────────────────────────────────────────── */

/**
 * May we vend this, and with what provider identifiers and price?
 *
 * ## Why this returns the provider's price rather than accepting one
 *
 * The caller does not get to tell this function what the package costs. `quotedAmount` is what the
 * CUSTOMER was shown, and it is used only to detect that it no longer matches — never to price the
 * debit. That inversion is the point of requirement "never allow a stale catalogue entry to cause an
 * incorrect debit": the only figure that can be charged is one read from the provider inside this
 * call.
 *
 * ## Why a mismatch refuses instead of silently charging the live price
 *
 * The previous behaviour logged `cable_price_mismatch` telemetry and charged the catalogue figure.
 * That is defensible for a rounding difference and indefensible for a real increase: the customer
 * confirmed ₦4,400 on a sheet and would be debited ₦6,200 with no further prompt. Refusing with
 * `currentAmount` lets the client re-confirm, which is the only outcome where the customer agreed to
 * the amount that actually left their wallet.
 */
export async function resolveVend(input: {
  kind: BillCategoryKey;
  billerPublicId: string;
  /** Null for electricity, where there is no package to name. */
  productPublicId: string | null;
  /** What the customer was shown, if anything. Compared, never charged. */
  quotedAmount?: number | null;
}): Promise<VendResolution> {
  const category = await categoryByKey(input.kind);
  if (!category || !category.isActive) return refuse("UNKNOWN_BILLER");

  const biller = await billerByPublicId(category.id, input.billerPublicId);
  if (!biller) return refuse("UNKNOWN_BILLER");
  if (!biller.isActive) return refuse("BILLER_DISABLED");

  /*
   * Electricity: no package, so no price to validate and no vend code to resolve. The customer's
   * amount IS the product, and `merchant-verify` is the guard that matters — which the route already
   * runs. Only the biller-level mapping is needed.
   */
  if (biller.amountIsUserEntered || input.productPublicId === null) {
    const mapping = await pickMapping({ billerId: biller.id, productId: null });
    if (!mapping) {
      const legacy = await legacyVendMapping({ kind: input.kind, billerPublicId: biller.publicId, productPublicId: null });
      if (!legacy) return refuse("NOT_MAPPED");
      return {
        ok: true,
        provider: legacy.provider,
        providerBillerId: legacy.providerBillerId,
        providerProductCode: null,
        providerProductCodes: {},
        amount: input.quotedAmount ?? 0,
        /*
         * Electricity has no package and therefore no catalogue cost: the customer names the amount
         * and the provider charges us that same face value (plus whatever commission they settle
         * separately). Null rather than a guess — a fabricated cost would corrupt the margin figures
         * this field exists to make honest.
         */
        providerCost: null,
        providerLabel: null,
        managed: false,
      };
    }
    return {
      ok: true,
      provider: mapping.provider,
      providerBillerId: mapping.providerBillerId,
      providerProductCode: null,
      providerProductCodes: {},
      amount: input.quotedAmount ?? 0,
      // See above: a customer-entered amount has no catalogue cost to compare against.
      providerCost: null,
      providerLabel: null,
      managed: true,
    };
  }

  const product = await productByPublicId(biller.id, input.productPublicId);

  /*
   * An unconfigured product is not an error.
   *
   * Pass-through is the documented default (see the header): a biller with no products configured
   * sells the provider's packages. So "we have no row for this slug" means "resolve it the way it
   * was resolved before this table existed", and only a CONFIGURED-and-disabled product is a
   * refusal. Treating unknown as a refusal here would have broken every cable purchase on the
   * deploy that added the table.
   */
  if (product && !product.isActive) return refuse("PRODUCT_DISABLED");

  /*
   * ── PULSEPAY'S PRICE, OR NO SALE ──────────────────────────────────────────
   *
   * Checked before the provider is consulted, because it does not depend on them. An unadopted
   * pass-through product (`product === null`) has no PulsePay price at all, and an adopted one may
   * not have been priced yet — both are unsellable, and neither may borrow a provider's figure.
   *
   * This is the requirement "no product goes live with an accidental provider-derived customer
   * price", expressed as the only place a cable debit can be priced.
   */
  const retail = product ? retailPriceOf(product) : null;
  if (retail === null) {
    console.warn(
      `[BillCatalogue] ${input.kind}/${biller.publicId}/${input.productPublicId} has no PulsePay ` +
        `retail price${product ? "" : " and is not adopted"} — refusing to sell it. Set a retail ` +
        `price in the bill catalogue; the provider's price is a COST and is never charged.`,
    );
    return refuse("RETAIL_PRICE_UNSET");
  }

  const providerCatalogue = await getBillerCatalogue(input.kind).catch(() => null);
  if (!providerCatalogue) return refuse("PRICE_UNAVAILABLE");

  const providerBiller = providerBillerFor(providerCatalogue, biller.publicId);
  const pkg = providerPackageFor(providerBiller, input.productPublicId);
  if (!pkg) return refuse("PRODUCT_WITHDRAWN");

  /*
   * The drift gate, now against OUR price rather than the provider's.
   *
   * The question it answers is "did the customer confirm the figure we are about to charge" — and
   * the figure we charge is the catalogue's. Comparing against `pkg.amount` made a provider's price
   * change look like ours, so a customer could be sent back to re-confirm a number that had not
   * moved, while a real change to our own price went through unchallenged.
   */
  if (
    typeof input.quotedAmount === "number" &&
    Number.isFinite(input.quotedAmount) &&
    input.quotedAmount > 0 &&
    Math.abs(input.quotedAmount - retail) > PRICE_DRIFT_TOLERANCE_NGN
  ) {
    return refuse("PRICE_CHANGED", retail);
  }

  const mapping = product ? await pickMapping({ billerId: biller.id, productId: product.id }) : null;
  /*
   * Resolved for EVERY provider, not just the winner, because the dispatcher will try more than one.
   * See providerCodesFor.
   */
  const perProvider = product
    ? await providerCodesFor({ billerId: biller.id, productId: product.id })
    : {};

  if (mapping) {
    return {
      ok: true,
      provider: mapping.provider,
      providerBillerId: mapping.providerBillerId,
      /*
       * `provider_product_code` when an operator pinned one, otherwise the code the provider's own
       * catalogue just gave us for this package. Both are the provider's value — the mapping only
       * decides whether a human overrode it, which is what makes a provider re-coding a bouquet a
       * one-row fix rather than a deploy.
       */
      providerProductCode: mapping.providerProductCode ?? pkg.itemId ?? null,
      /* Every provider's own code, so the fallback is not handed the primary's. */
      providerProductCodes: perProvider,
      // OUR price is charged; THEIR price is the cost we book against it.
      amount: retail,
      providerCost: pkg.amount,
      providerLabel: pkg.label ?? null,
      managed: true,
    };
  }

  /*
   * No PulsePay mapping. Fall back to how this resolved before the catalogue existed, so an
   * un-adopted product keeps working — the "no competing systems" requirement met by making the
   * legacy path a fallback of the new one rather than a parallel route.
   */
  const legacy = await legacyVendMapping({
    kind: input.kind,
    billerPublicId: biller.publicId,
    productPublicId: input.productPublicId,
  });

  return {
    ok: true,
    provider: legacy?.provider ?? "psb",
    providerBillerId: legacy?.providerBillerId ?? null,
    /*
     * Null rather than the catalogue's `itemId` when nothing is mapped.
     *
     * Null means "let the provider chain resolve this as it always has" — 9PSB's price-matching
     * `resolveBillsItemId`, VTpass's variation lookup. Passing a code we had not been configured to
     * trust would bypass those guards on the strength of a catalogue we did not curate.
     */
    providerProductCode: legacy?.providerProductCode ?? null,
    providerProductCodes: perProvider,
    amount: retail,
    providerCost: pkg.amount,
    providerLabel: pkg.label ?? null,
    managed: false,
  };
}

/**
 * EVERY provider's own code for this product, not just the winning one.
 *
 * ## Why one code is not enough
 *
 * `pickMapping` returns a single provider — the primary. But `bills.deliverBill` runs a CHAIN:
 * 9PSB first, then VTpass. Passing one `itemId` down that chain means the fallback receives the
 * PRIMARY's code, and the two providers' codes have no relationship whatsoever — our DStv Padi is
 * `ng_dstv_nltese36` at 9PSB and `dstv-padi` at VTpass. So VTpass would be handed a 9PSB itemId,
 * fail to find it, and refuse. The fallback could never work for cable, which is exactly the
 * "TV is not working" symptom.
 *
 * Since cable now REQUIRES an explicit mapping at whichever provider serves it (the amount charged
 * is PulsePay's retail price and can no longer identify a bouquet), each provider has to be handed
 * its OWN code. This returns that map so the dispatcher can scope each attempt.
 *
 * Product-level code wins; the provider's biller id is inherited from its biller-level row, so an
 * operator does not repeat it on every bouquet.
 */
async function providerCodesFor(input: {
  billerId: number;
  productId: number | null;
}): Promise<Record<string, string>> {
  const mappings = await mappingsForVend(input);
  const out: Record<string, string> = {};
  for (const m of mappings) {
    // Only a product-level row carries a vend code; a biller-level row carries the biller id.
    if (m.productId === null) continue;
    const code = m.providerProductCode?.trim();
    if (!code) continue;
    // First wins: `mappingsForVend` is ordered by priority, so this is the operator's preference.
    if (!(m.provider in out)) out[m.provider] = code;
  }
  return out;
}

/** The best active mapping: product-level beats biller-level, then lowest priority wins. */
async function pickMapping(input: { billerId: number; productId: number | null }) {
  const mappings = await mappingsForVend(input);
  if (mappings.length === 0) return null;

  const productLevel = mappings.filter((m) => m.productId !== null);
  const billerLevel = mappings.filter((m) => m.billerId !== null);

  if (input.productId !== null && productLevel.length > 0) {
    const best = productLevel[0]!;
    /*
     * A product mapping carries the vend code; the biller id usually lives on the biller-level row
     * for the same provider. Merged here so an operator does not have to repeat the biller id on
     * every one of forty bouquets.
     */
    const companion = billerLevel.find((m) => m.provider === best.provider);
    return {
      provider: best.provider,
      providerBillerId: best.providerBillerId ?? companion?.providerBillerId ?? null,
      providerProductCode: best.providerProductCode ?? null,
    };
  }

  const best = billerLevel[0];
  if (!best) return null;
  return {
    provider: best.provider,
    providerBillerId: best.providerBillerId ?? null,
    providerProductCode: best.providerProductCode ?? null,
  };
}
