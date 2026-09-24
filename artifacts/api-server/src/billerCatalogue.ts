import { bankControls } from "@workspace/db";
import { DISCO_IDS } from "@workspace/nigeria";
import { eq } from "drizzle-orm";

import { db } from "./db.js";
import * as psbVas from "./psb-vas.js";

export interface CataloguePackage {
  itemId: string;
  planName: string;
  label: string;
  displayName?: string;
  amount: number;
}

export interface CatalogueBiller {
  billerId: string;
  id: string;
  name: string;
  packages: CataloguePackage[];
  amountIsUserEntered: boolean;
  customerIdField: string | null;
}

export type CatalogueKind = "cable" | "electricity";

export interface BillerCatalogue {
  kind: CatalogueKind;
  billers: CatalogueBiller[];
  source: "provider" | "cache";
  fetchedAt: string;
}

export const CATALOGUE_CACHE_KEY = "bills_catalogue_cache";

const MEMORY_TTL_MS = 6 * 60 * 60 * 1000;

interface CacheEntry {
  catalogue: BillerCatalogue;
  expiresAt: number;
}
const memory = new Map<CatalogueKind, CacheEntry>();

export function resetCatalogueCache(): void {
  memory.clear();
}

function categoryMatches(kind: CatalogueKind, name: string): boolean {
  const n = name.toLowerCase();
  if (kind === "cable") return /cable|\btv\b|pay\s?tv|decoder/.test(n);
  return /electric|power|disco|energy/.test(n);
}

export function packageDisplayName(label: string, amount: number): string {
  const name = String(label ?? "").trim();
  if (!name) return name;

  const match = name.match(/^(.*?)[\s]*[-–—|:,]?[\s]*(?:₦|NGN|N)?\s?([\d][\d,]*(?:\.\d+)?)\s*$/i);
  if (!match) return name;

  const [, head, digits] = match;
  const trailing = Number.parseFloat(digits.replace(/,/g, ""));
  if (!Number.isFinite(trailing)) return name;

  if (Math.round(trailing) !== Math.round(amount)) return name;

  const cleaned = head.replace(/[\s]*[-–—|:,]+\s*$/, "").trim();

  return cleaned || name;
}

export function slugifyPlanName(itemName: string): string {
  return itemName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function clientBillerId(kind: CatalogueKind, providerName: string): string | null {
  const n = providerName.toLowerCase();
  if (kind === "cable") {
    if (n.includes("dstv") || n.includes("multichoice")) return "DSTV";
    if (n.includes("gotv")) return "GOTV";
    if (n.includes("startime") || n.includes("star times")) return "Startimes";
    return null;
  }
  const map: Array<[RegExp, string]> = [
    [/ikeja|\bikedc\b/, "IKEJA"],
    [/\beko\b|\bekedc\b/, "EKO"],
    [/abuja|\baedc\b/, "AEDC"],
    [/port\s?harcourt|\bphed\b/, "PHED"],
    [/kano|\bkedco\b/, "KANO"],
    [/enugu|\beedc\b/, "ENUGU"],
    [/ibadan|\bibedc\b|\biedc\b/, "IBEDC"],
    [/benin|\bbedc\b/, "BEDC"],
    [/\bjos\b|\bjedc\b/, "JOS"],
    [/kaduna|\bkaedco\b|\bkedc\b/, "KADUNA"],
    [/yola|\byedc\b/, "YOLA"],
  ];
  for (const [pattern, id] of map) if (pattern.test(n)) return isSellableDisco(id) ? id : null;
  return null;
}

function isSellableDisco(id: string): boolean {
  return (DISCO_IDS as readonly string[]).includes(id);
}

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
    const raw = item.amount;
    if (raw === undefined || raw === null || String(raw).trim() === "") continue;
    const amount = Number.parseFloat(String(raw));
    if (!Number.isFinite(amount) || amount <= 0) continue;

    const label = String(item.itemName ?? "").trim();
    if (!label) continue;

    packages.push({
      itemId: String(item.itemId ?? ""),
      planName: slugifyPlanName(label),
      label,
      displayName: packageDisplayName(label, amount),
      amount,
    });
  }

  packages.sort((a, b) => a.amount - b.amount);

  return { packages, amountIsUserEntered: packages.length === 0, customerIdField };
}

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
    if (!id) continue;
    if (billers.some((b) => b.id === id)) continue;

    let fields: psbVas.PsbBillerField[] = [];
    try {
      fields = await psbVas.getBillerFields(biller.id);
    } catch (err: any) {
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
    console.warn(`[BillerCatalogue] could not persist ${kind}: ${err?.message}`);
  }
}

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

  const persisted = await readPersisted();
  const fallback = persisted[kind];
  if (fallback && Array.isArray(fallback.billers) && fallback.billers.length > 0) {
    return withDisplayNames({ ...fallback, kind, source: "cache" });
  }

  return null;
}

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
    biller.packages.find((p) => p.planName.split("-").includes(wanted));
  if (!hit) return null;

  return { amount: hit.amount, label: hit.label, itemId: hit.itemId };
}

export async function catalogueBillerId(
  kind: CatalogueKind,
  productKey: string,
): Promise<string | null> {
  const catalogue = await getBillerCatalogue(kind);
  if (!catalogue) return null;
  return billerIdFromCatalogue(catalogue.billers, productKey);
}

export function billerIdFromCatalogue(
  billers: readonly Pick<CatalogueBiller, "id" | "billerId">[],
  productKey: string,
): string | null {
  const billerHalf = String(productKey ?? "").split(":")[0]?.trim();
  if (!billerHalf) return null;

  const biller = billers.find((b) => b.id.toLowerCase() === billerHalf.toLowerCase());
  const id = biller?.billerId;
  return id && String(id).trim() ? String(id).trim() : null;
}
