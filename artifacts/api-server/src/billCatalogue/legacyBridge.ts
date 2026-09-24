import { eq } from "drizzle-orm";
import { bankControls } from "@workspace/db";
import { db } from "../db.js";
import type { BillCategoryKey } from "./types.js";

const LEGACY_MAP_KEYS: ReadonlyArray<{ provider: "psb" | "vtpass"; key: string }> = [
  { provider: "psb", key: "bills_product_map_9psb" },
  { provider: "vtpass", key: "bills_product_map_vtpass" },
];

interface LegacyMap {
  cable?: Record<string, string>;
  electricity?: Record<string, string>;
}

async function readLegacyMap(key: string): Promise<LegacyMap | null> {
  try {
    const [row] = await db.select({ value: bankControls.value }).from(bankControls).where(eq(bankControls.key, key));
    if (!row?.value) return null;
    return JSON.parse(row.value) as LegacyMap;
  } catch {
    return null;
  }
}

export async function legacyVendMapping(input: {
  kind: BillCategoryKey;
  billerPublicId: string;
  productPublicId: string | null;
}): Promise<{ provider: string; providerBillerId: string | null; providerProductCode: string | null } | null> {
  const fullKey = input.productPublicId
    ? `${input.billerPublicId}:${input.productPublicId}`.toLowerCase()
    : null;
  const billerKey = input.billerPublicId.toLowerCase();

  for (const { provider, key } of LEGACY_MAP_KEYS) {
    const map = await readLegacyMap(key);
    const table = map?.[input.kind];
    if (!table) continue;

    for (const [rawKey, rawValue] of Object.entries(table)) {
      const candidate = String(rawKey ?? "").trim().toLowerCase();
      if (candidate !== fullKey && candidate !== billerKey) continue;

      const value = String(rawValue ?? "").trim();
      if (!value) continue;

      const colon = value.indexOf(":");
      if (provider === "vtpass" && colon > 0) {
        return {
          provider,
          providerBillerId: value.slice(0, colon),
          providerProductCode: value.slice(colon + 1) || null,
        };
      }
      return { provider, providerBillerId: value, providerProductCode: null };
    }
  }

  return null;
}

export async function legacyMappingSummary(): Promise<
  Array<{ provider: string; kind: string; key: string; value: string }>
> {
  const out: Array<{ provider: string; kind: string; key: string; value: string }> = [];
  for (const { provider, key } of LEGACY_MAP_KEYS) {
    const map = await readLegacyMap(key);
    if (!map) continue;
    for (const kind of ["cable", "electricity"] as const) {
      for (const [mapKey, mapValue] of Object.entries(map[kind] ?? {})) {
        out.push({ provider, kind, key: mapKey, value: String(mapValue ?? "") });
      }
    }
  }
  return out;
}
