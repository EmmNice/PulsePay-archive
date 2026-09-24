import {
  serviceVariations,
  vtpassConfigured,
  type VtpassVariation,
} from "../vtpass.js";
import { paymentConfig } from "../payment/config/PaymentConfig.js";

export type VtpassKind = "airtime" | "data" | "electricity" | "cable" | "broadband";

export const VTPASS_SERVICE_IDS: Readonly<Record<VtpassKind, Readonly<Record<string, string>>>> = {
  airtime: {
    mtn: "mtn",
    airtel: "airtel",
    glo: "glo",
    "9mobile": "etisalat",
    etisalat: "etisalat",
  },
  data: {
    mtn: "mtn-data",
    airtel: "airtel-data",
    glo: "glo-data",
    "9mobile": "etisalat-data",
    etisalat: "etisalat-data",
    smile: "smile-direct",
    spectranet: "spectranet",
  },
  electricity: {
    ikeja: "ikeja-electric",
    eko: "eko-electric",
    aedc: "abuja-electric",
    phed: "portharcourt-electric",
    kano: "kano-electric",
    enugu: "enugu-electric",
    ibedc: "ibadan-electric",
    bedc: "benin-electric",

    ikejaelectric: "ikeja-electric",
    ekoelectric: "eko-electric",
    kanoelectric: "kano-electric",
    portharcourtelectric: "portharcourt-electric",
    joselectric: "jos-electric",
    ibadanelectric: "ibadan-electric",
    kadunaelectric: "kaduna-electric",
    abujaelectric: "abuja-electric",
    enuguelectric: "enugu-electric",
    beninelectric: "benin-electric",
    abaelectric: "aba-electric",
    yolaelectric: "yola-electric",
  },
  cable: {
    dstv: "dstv",
    gotv: "gotv",
    startimes: "startimes",
    showmax: "showmax",
  },
  broadband: {
    smile: "smile-direct",
    spectranet: "spectranet",
  },
};

export function normaliseBillerKey(raw: string): string {
  return String(raw ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function serviceIdFor(kind: VtpassKind, productKey: string): string | null {
  const billerHalf = String(productKey ?? "").split(":")[0] ?? "";
  const key = normaliseBillerKey(billerHalf);
  return VTPASS_SERVICE_IDS[kind]?.[key] ?? null;
}

const TTL_MS = Number.parseInt(process.env.VTPASS_CATALOGUE_TTL_MS ?? "21600000", 10);

interface CacheEntry {
  fetchedAt: number;
  variations: VtpassVariation[];
}
const cache = new Map<string, CacheEntry>();

export function invalidateVtpassCatalogue(): void {
  const had = cache.size;
  cache.clear();
  if (had) console.log(`[VtpassCatalogue] invalidated ${had} cached service variation list(s)`);
}

export const vtpassCatalogueSize = () => cache.size;

export async function getVtpassVariations(serviceID: string): Promise<VtpassVariation[]> {
  if (!vtpassConfigured()) return [];
  const hit = cache.get(serviceID);
  if (hit && Date.now() - hit.fetchedAt < TTL_MS) return hit.variations;
  try {
    const variations = await serviceVariations(serviceID);
    if (variations.length) cache.set(serviceID, { fetchedAt: Date.now(), variations });
    return variations;
  } catch (err: any) {
    console.warn(`[VtpassCatalogue] could not load variations for ${serviceID}: ${err?.message}`);
    return hit?.variations ?? [];
  }
}

export interface VtpassPackage {
  serviceID: string;
  variationCode: string;
  name: string;
  amount: number;
  fixedPrice: boolean;
  priceKnown: boolean;
}

const PRICE_TOLERANCE_NGN = Number.parseFloat(process.env.VTPASS_PRICE_TOLERANCE_NGN ?? "1");

export async function resolveVtpassPackage(input: {
  kind: VtpassKind;
  productKey: string;
  amount: number;
  mappedValue?: string | null;
}): Promise<VtpassPackage | null> {
  const mapped = (input.mappedValue ?? "").trim();
  if (mapped) {
    const [svc, ...rest] = mapped.split(":");
    const variationCode = rest.join(":").trim();
    if (svc?.trim() && variationCode) {
      const variations = await getVtpassVariations(svc.trim());
      const found = variations.find((v) => v.variation_code === variationCode);
      return {
        serviceID: svc.trim(),
        variationCode,
        name: found?.name ?? variationCode,
        amount: found ? Number.parseFloat(String(found.variation_amount)) : input.amount,
        fixedPrice: (found?.fixedPrice ?? "Yes").toLowerCase() === "yes",
        priceKnown: Boolean(found),
      };
    }
    console.error(
      `[VtpassCatalogue] mapping "${mapped}" for ${input.kind}/${input.productKey} is not ` +
        `"serviceID:variation_code" — ignoring it and falling back to the catalogue.`,
    );
  }

  console.warn(
    `[VtpassCatalogue] ${input.kind}/${input.productKey} has no VTpass mapping, and a package is ` +
      `never inferred from the amount charged (that is PulsePay's retail price, not VTpass's). ` +
      `Map it explicitly to vend it here.`,
  );
  return null;
}

export function priceMatches(debited: number, packagePrice: number): boolean {
  if (!Number.isFinite(packagePrice) || packagePrice <= 0) return false;
  return Math.abs(debited - packagePrice) <= PRICE_TOLERANCE_NGN;
}

export function coversCost(collected: number, packagePrice: number): boolean {
  if (!Number.isFinite(packagePrice) || packagePrice <= 0) return false;
  return collected + PRICE_TOLERANCE_NGN >= packagePrice;
}

export const vtpassPriceToleranceNgn = () => PRICE_TOLERANCE_NGN;

export type VtpassVerifyOutcome = "ok" | "not_found" | "not_required" | "unavailable";

export interface VtpassVerifyResult {
  outcome: VtpassVerifyOutcome;
  customerName?: string;
  address?: string;
  renewalAmount?: number;
  currentPackage?: string;
  dueDate?: string;
  minimumAmount?: number;
}

export async function verifyVtpassCustomer(input: {
  kind: VtpassKind;
  productKey: string;
  customerId: string;
}): Promise<VtpassVerifyResult> {
  if (input.kind === "airtime" || input.kind === "data") return { outcome: "not_required" };
  if (!vtpassConfigured()) return { outcome: "not_required" };

  const serviceID = serviceIdFor(input.kind, input.productKey);
  if (!serviceID) return { outcome: "not_required" };

  const meterType = String(input.productKey).split(":")[1]?.trim().toLowerCase();

  try {
    const { merchantVerify } = await import("../vtpass.js");
    const reply = await merchantVerify({
      serviceID,
      billersCode: input.customerId,
      ...(input.kind === "electricity" && meterType ? { type: meterType } : {}),
    });
    const content = (reply.envelope as any)?.content;
    const code = reply.code;

    if (code !== "000" || !content || typeof content !== "object") {
      return { outcome: "unavailable" };
    }
    const name = content.Customer_Name ?? content.customer_name ?? content.Customer_name;
    if (!name || String(name).trim() === "") {
      return { outcome: "not_found" };
    }
    const num = (v: unknown): number | undefined => {
      const n = Number.parseFloat(String(v ?? ""));
      return Number.isFinite(n) ? n : undefined;
    };
    return {
      outcome: "ok",
      customerName: String(name).trim(),
      address: content.Address ? String(content.Address) : undefined,
      renewalAmount: num(content.Renewal_Amount),
      currentPackage: content.Current_Bouquet ? String(content.Current_Bouquet) : undefined,
      dueDate: content.Due_Date ? String(content.Due_Date) : undefined,
      minimumAmount: num(content.Min_Purchase_Amount ?? content.Minimum_Amount),
    };
  } catch (err: any) {
    console.warn(`[VtpassCatalogue] merchant-verify failed for ${serviceID}: ${err?.message}`);
    return { outcome: "unavailable" };
  }
}

export function vtpassServes(kind: string): kind is VtpassKind {
  return (
    vtpassConfigured() &&
    (kind === "airtime" || kind === "data" || kind === "electricity" || kind === "cable" || kind === "broadband")
  );
}

export function vtpassCatalogueStatus() {
  return {
    cachedServices: [...cache.keys()],
    ttlMs: TTL_MS,
    priceToleranceNgn: PRICE_TOLERANCE_NGN,
    mode: paymentConfig.vtpass.isLive ? "live" : "sandbox",
  };
}
