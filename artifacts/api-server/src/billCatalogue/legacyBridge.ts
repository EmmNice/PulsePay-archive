/**
 * The bridge to the mappings that already exist in `bank_controls`.
 *
 * ## Why a bridge and not a migration of the data
 *
 * There are two JSON maps in production today — `bills_product_map_9psb` and
 * `bills_product_map_vtpass` — written through `PUT /api/admin/bills/mapping`, which must keep
 * working. The tempting move is to copy their contents into the new tables on boot and be done.
 *
 * That would be wrong in a specific way. Copying makes two writable sources of truth for the same
 * fact: an operator who edits the old endpoint afterwards would see their change accepted, take
 * effect nowhere, and have no way to tell. The failure would present as "I mapped it and it still
 * says not mapped" — which is close to the shape of the VTpass electricity incident, where a
 * configuration surface existed and silently governed nothing.
 *
 * So the old maps stay authoritative for anything the new tables do not cover, and the new tables
 * take precedence where they do. `resolveVend` consults PulsePay's mapping first and calls this only
 * when there is none. An operator adopts a product by mapping it here; until they do, it resolves
 * exactly as it did before this module existed.
 *
 * ## What this deliberately does NOT do
 *
 * It does not reimplement provider resolution. Reading a map key is all that belongs here; deriving
 * a 9PSB biller id from their live catalogue, or a VTpass serviceID from the service table, stays in
 * `psb-bills.ts` and `vtpassCatalogue.ts` where the guards live. Returning `null` from here means
 * "let the provider chain resolve it as it always has", which is a supported outcome, not a failure.
 */
import { eq } from "drizzle-orm";
import { bankControls } from "@workspace/db";
import { db } from "../db.js";
import type { BillCategoryKey } from "./types.js";

/** The `bank_controls` keys the existing admin endpoint writes. */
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
    /*
     * Unreadable or malformed. Null, not a throw: the provider chain has its own handling for a
     * corrupt map (VTpass disables itself outright, which is stricter than anything this bridge
     * should decide) and a JSON syntax error here must not take down a storefront read.
     */
    return null;
  }
}

/**
 * Look a product up in the old maps.
 *
 * The keys are matched the way the old code matches them — the full `${biller}:${plan}` product key
 * first, then the biller half alone — and case-insensitively, because the values were typed by hand
 * into an admin form.
 *
 * The stored value is provider-shaped and differs per provider: 9PSB stores a biller id
 * (`CW-DSTV`), VTpass stores `serviceID:variation_code`. Both are returned split into the two fields
 * the vend path uses, so the caller never has to know which provider wrote which shape.
 */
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

      /*
       * VTpass writes `serviceID:variation_code`; 9PSB writes a bare biller id. Split on the first
       * colon only — a variation code may contain one.
       */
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

/**
 * Everything the old maps say, for the admin screen's "inherited from the legacy mapping" column.
 *
 * Read-only and presentational. It exists so an operator can see what they are about to replace
 * before they replace it — adopting a mapping blind is how a working product becomes a broken one.
 */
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
