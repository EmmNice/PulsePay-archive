/**
 * Every read and write of the PulsePay bill catalogue tables.
 *
 * One module so the query shapes exist once. In particular `activeBillers` and `activeProducts`
 * apply BOTH `is_active` and `archived_at IS NULL`, and the storefront and the vend path share
 * those functions — a second hand-written predicate is how a disabled product ends up purchasable
 * on one path and hidden on the other.
 *
 * ## Why the reads are unclamped and uncached
 *
 * The whole catalogue is a few hundred rows behind two covering indexes. A cache here would buy
 * microseconds and cost the property that matters most on an admin surface: an operator who
 * disables a product expects it gone from the storefront on the next request, not at the end of a
 * TTL. The provider catalogue is the expensive read and it is already cached in `billerCatalogue.ts`.
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  billCatalogueBillers,
  billCatalogueCategories,
  billCatalogueProducts,
  billCatalogueProviderMappings,
  type BillCatalogueBiller,
  type BillCatalogueCategory,
  type BillCatalogueProduct,
  type BillCatalogueProviderMapping,
} from "@workspace/db";
import { db } from "../db.js";

export type { BillCatalogueBiller, BillCatalogueCategory, BillCatalogueProduct, BillCatalogueProviderMapping };

/* ── Categories ─────────────────────────────────────────────────────────────── */

export async function listCategories(opts: { includeInactive?: boolean } = {}): Promise<BillCatalogueCategory[]> {
  const rows = await db
    .select()
    .from(billCatalogueCategories)
    .orderBy(asc(billCatalogueCategories.sortOrder), asc(billCatalogueCategories.id));
  return opts.includeInactive ? rows : rows.filter((c) => c.isActive);
}

export async function categoryByKey(key: string): Promise<BillCatalogueCategory | null> {
  const [row] = await db
    .select()
    .from(billCatalogueCategories)
    .where(eq(billCatalogueCategories.key, key));
  return row ?? null;
}

/* ── Billers ────────────────────────────────────────────────────────────────── */

/**
 * Billers for the admin list: everything not archived, disabled ones included.
 *
 * The admin screen has to show a disabled row — that is how it gets re-enabled.
 */
export async function listBillersForAdmin(categoryId: number): Promise<BillCatalogueBiller[]> {
  return db
    .select()
    .from(billCatalogueBillers)
    .where(and(eq(billCatalogueBillers.categoryId, categoryId), isNull(billCatalogueBillers.archivedAt)))
    .orderBy(asc(billCatalogueBillers.sortOrder), asc(billCatalogueBillers.id));
}

/** Billers for the storefront: active and not archived. */
export async function activeBillers(categoryId: number): Promise<BillCatalogueBiller[]> {
  return db
    .select()
    .from(billCatalogueBillers)
    .where(
      and(
        eq(billCatalogueBillers.categoryId, categoryId),
        eq(billCatalogueBillers.isActive, true),
        isNull(billCatalogueBillers.archivedAt),
      ),
    )
    .orderBy(asc(billCatalogueBillers.sortOrder), asc(billCatalogueBillers.id));
}

export async function billerById(id: number): Promise<BillCatalogueBiller | null> {
  const [row] = await db.select().from(billCatalogueBillers).where(eq(billCatalogueBillers.id, id));
  return row ?? null;
}

/**
 * A biller by the id that travels on the wire, within one category.
 *
 * Case-insensitive because the wire value's casing is fixed by a zod enum (`Startimes`) while an
 * operator typing into an admin form is not going to reproduce it. Matching exactly here would make
 * a correctly-configured biller unreachable for a reason nobody would guess.
 */
export async function billerByPublicId(
  categoryId: number,
  publicId: string,
): Promise<BillCatalogueBiller | null> {
  const [row] = await db
    .select()
    .from(billCatalogueBillers)
    .where(
      and(
        eq(billCatalogueBillers.categoryId, categoryId),
        sql`lower(${billCatalogueBillers.publicId}) = lower(${publicId})`,
        isNull(billCatalogueBillers.archivedAt),
      ),
    );
  return row ?? null;
}

/* ── Products ───────────────────────────────────────────────────────────────── */

export async function listProductsForAdmin(billerId: number): Promise<BillCatalogueProduct[]> {
  return db
    .select()
    .from(billCatalogueProducts)
    .where(and(eq(billCatalogueProducts.billerId, billerId), isNull(billCatalogueProducts.archivedAt)))
    .orderBy(asc(billCatalogueProducts.sortOrder), asc(billCatalogueProducts.id));
}

export async function activeProducts(billerId: number): Promise<BillCatalogueProduct[]> {
  return db
    .select()
    .from(billCatalogueProducts)
    .where(
      and(
        eq(billCatalogueProducts.billerId, billerId),
        eq(billCatalogueProducts.isActive, true),
        isNull(billCatalogueProducts.archivedAt),
      ),
    )
    .orderBy(asc(billCatalogueProducts.sortOrder), asc(billCatalogueProducts.id));
}

/**
 * Every non-archived product for a set of billers, in one query.
 *
 * The storefront needs products for up to eleven billers; doing that as eleven queries is the
 * N+1 that turns a 20ms page into 200ms for no reason. Returned as a Map keyed by biller id.
 */
export async function productsForBillers(
  billerIds: number[],
): Promise<Map<number, BillCatalogueProduct[]>> {
  const out = new Map<number, BillCatalogueProduct[]>();
  if (billerIds.length === 0) return out;

  const rows = await db
    .select()
    .from(billCatalogueProducts)
    .where(and(inArray(billCatalogueProducts.billerId, billerIds), isNull(billCatalogueProducts.archivedAt)))
    .orderBy(asc(billCatalogueProducts.sortOrder), asc(billCatalogueProducts.id));

  for (const row of rows) {
    const list = out.get(row.billerId) ?? [];
    list.push(row);
    out.set(row.billerId, list);
  }
  return out;
}

export async function productById(id: number): Promise<BillCatalogueProduct | null> {
  const [row] = await db.select().from(billCatalogueProducts).where(eq(billCatalogueProducts.id, id));
  return row ?? null;
}

export async function productByPublicId(
  billerId: number,
  publicId: string,
): Promise<BillCatalogueProduct | null> {
  const [row] = await db
    .select()
    .from(billCatalogueProducts)
    .where(
      and(
        eq(billCatalogueProducts.billerId, billerId),
        sql`lower(${billCatalogueProducts.publicId}) = lower(${publicId})`,
        isNull(billCatalogueProducts.archivedAt),
      ),
    );
  return row ?? null;
}

/* ── Provider mappings ──────────────────────────────────────────────────────── */

/**
 * Active mappings for a product and for its biller, best first.
 *
 * Both levels in one query because a vend needs both halves: cable's biller-level row supplies the
 * provider's biller id and the product-level row supplies the bouquet code. Ordered by `priority`
 * so the caller can take the first provider that has what it needs.
 */
export async function mappingsForVend(input: {
  billerId: number;
  productId: number | null;
}): Promise<BillCatalogueProviderMapping[]> {
  const target = input.productId
    ? sql`(${billCatalogueProviderMappings.billerId} = ${input.billerId} OR ${billCatalogueProviderMappings.productId} = ${input.productId})`
    : sql`${billCatalogueProviderMappings.billerId} = ${input.billerId}`;

  return db
    .select()
    .from(billCatalogueProviderMappings)
    .where(and(eq(billCatalogueProviderMappings.isActive, true), target))
    .orderBy(asc(billCatalogueProviderMappings.priority), asc(billCatalogueProviderMappings.id));
}

/** Every mapping touching a biller or any of its products — for the admin editor. */
export async function mappingsForBiller(billerId: number): Promise<BillCatalogueProviderMapping[]> {
  return db
    .select()
    .from(billCatalogueProviderMappings)
    .where(
      sql`${billCatalogueProviderMappings.billerId} = ${billerId}
          OR ${billCatalogueProviderMappings.productId} IN (
            SELECT id FROM bill_catalogue_products WHERE biller_id = ${billerId}
          )`,
    )
    .orderBy(asc(billCatalogueProviderMappings.provider), asc(billCatalogueProviderMappings.priority));
}

export async function mappingById(id: number): Promise<BillCatalogueProviderMapping | null> {
  const [row] = await db
    .select()
    .from(billCatalogueProviderMappings)
    .where(eq(billCatalogueProviderMappings.id, id));
  return row ?? null;
}

/**
 * How many products a biller has mapped at each provider — for the admin list's "12/40 mapped".
 *
 * An unmapped product looks identical to a mapped one on an admin screen until somebody tries to buy
 * it, so the count is the signal that stops a half-configured biller being switched on.
 */
export async function mappedProductCount(billerId: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(DISTINCT ${billCatalogueProviderMappings.productId})::int` })
    .from(billCatalogueProviderMappings)
    .where(
      and(
        eq(billCatalogueProviderMappings.isActive, true),
        sql`${billCatalogueProviderMappings.productId} IN (
          SELECT id FROM bill_catalogue_products WHERE biller_id = ${billerId} AND archived_at IS NULL
        )`,
      ),
    );
  return row?.n ?? 0;
}


/**
 * Every biller public id in a category, whatever its state.
 *
 * Used only to decide which provider billers may pass through, so it deliberately ignores
 * `is_active` AND `archived_at`: having a row at all means an operator has an opinion about this
 * biller, and the provider offering it is not grounds for overriding that opinion. See the note in
 * `resolve.ts`'s `loadOurs` for the bug that made this a separate query.
 */
export async function allBillerPublicIds(categoryId: number): Promise<string[]> {
  const rows = await db
    .select({ publicId: billCatalogueBillers.publicId })
    .from(billCatalogueBillers)
    .where(eq(billCatalogueBillers.categoryId, categoryId));
  return rows.map((r) => r.publicId);
}
