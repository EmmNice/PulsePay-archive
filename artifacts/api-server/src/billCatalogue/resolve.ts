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

export const PRICE_DRIFT_TOLERANCE_NGN = 1;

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

function providerBillerFor(catalogue: BillerCatalogue | null, publicId: string): CatalogueBiller | null {
  if (!catalogue) return null;
  return catalogue.billers.find((b) => b.id.toLowerCase() === publicId.toLowerCase()) ?? null;
}

function providerPackageFor(biller: CatalogueBiller | null, productPublicId: string) {
  if (!biller) return null;
  const wanted = slugifyPlanName(productPublicId);
  return (
    biller.packages.find((p) => p.planName === wanted) ??
    biller.packages.find((p) => p.planName.split("-").includes(wanted)) ??
    null
  );
}

export async function resolveStorefront(kind: BillCategoryKey): Promise<Storefront> {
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
        ?
          []
        : configured.length > 0
          ? active.map((product) => managedProduct(product, providerBiller, theirs !== null))
          : (providerBiller?.packages ?? []).map(passThroughProduct(theirs !== null)),
    });
  }

  if (theirs) {
    for (const providerBiller of theirs.billers) {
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

  const known = new Set(
    (await allBillerPublicIds(category.id)).map((id) => id.toLowerCase()),
  );

  return { category, billers, products, known };
}

function managedProduct(
  product: BillCatalogueProduct,
  providerBiller: CatalogueBiller | null,
  priceKnown: boolean,
): StorefrontProduct {
  const pkg = providerPackageFor(providerBiller, product.publicId);
  const retail = retailPriceOf(product);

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
    amount: reason === null ? retail : null,
    purchasable: reason === null,
    unavailableReason: reason,
    managed: true,
  };
}

function passThroughProduct(_priceKnown: boolean) {
  return (pkg: CatalogueBiller["packages"][number]): StorefrontProduct => ({
    publicId: pkg.planName,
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
    customerIdLabel: biller.customerIdField ?? null,
    amountIsUserEntered: biller.amountIsUserEntered,
    isFeatured: false,
    managed: false,
    products: biller.packages.map(passThroughProduct(true)),
  };
}

export async function resolveVend(input: {
  kind: BillCategoryKey;
  billerPublicId: string;
  productPublicId: string | null;
  quotedAmount?: number | null;
}): Promise<VendResolution> {
  const category = await categoryByKey(input.kind);
  if (!category || !category.isActive) return refuse("UNKNOWN_BILLER");

  const biller = await billerByPublicId(category.id, input.billerPublicId);
  if (!biller) return refuse("UNKNOWN_BILLER");
  if (!biller.isActive) return refuse("BILLER_DISABLED");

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
      providerCost: null,
      providerLabel: null,
      managed: true,
    };
  }

  const product = await productByPublicId(biller.id, input.productPublicId);

  if (product && !product.isActive) return refuse("PRODUCT_DISABLED");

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

  if (
    typeof input.quotedAmount === "number" &&
    Number.isFinite(input.quotedAmount) &&
    input.quotedAmount > 0 &&
    Math.abs(input.quotedAmount - retail) > PRICE_DRIFT_TOLERANCE_NGN
  ) {
    return refuse("PRICE_CHANGED", retail);
  }

  const mapping = product ? await pickMapping({ billerId: biller.id, productId: product.id }) : null;
  const perProvider = product
    ? await providerCodesFor({ billerId: biller.id, productId: product.id })
    : {};

  if (mapping) {
    return {
      ok: true,
      provider: mapping.provider,
      providerBillerId: mapping.providerBillerId,
      providerProductCode: mapping.providerProductCode ?? pkg.itemId ?? null,
      providerProductCodes: perProvider,
      amount: retail,
      providerCost: pkg.amount,
      providerLabel: pkg.label ?? null,
      managed: true,
    };
  }

  const legacy = await legacyVendMapping({
    kind: input.kind,
    billerPublicId: biller.publicId,
    productPublicId: input.productPublicId,
  });

  return {
    ok: true,
    provider: legacy?.provider ?? "psb",
    providerBillerId: legacy?.providerBillerId ?? null,
    providerProductCode: legacy?.providerProductCode ?? null,
    providerProductCodes: perProvider,
    amount: retail,
    providerCost: pkg.amount,
    providerLabel: pkg.label ?? null,
    managed: false,
  };
}

async function providerCodesFor(input: {
  billerId: number;
  productId: number | null;
}): Promise<Record<string, string>> {
  const mappings = await mappingsForVend(input);
  const out: Record<string, string> = {};
  for (const m of mappings) {
    if (m.productId === null) continue;
    const code = m.providerProductCode?.trim();
    if (!code) continue;
    if (!(m.provider in out)) out[m.provider] = code;
  }
  return out;
}

async function pickMapping(input: { billerId: number; productId: number | null }) {
  const mappings = await mappingsForVend(input);
  if (mappings.length === 0) return null;

  const productLevel = mappings.filter((m) => m.productId !== null);
  const billerLevel = mappings.filter((m) => m.billerId !== null);

  if (input.productId !== null && productLevel.length > 0) {
    const best = productLevel[0]!;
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
