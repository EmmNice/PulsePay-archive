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

export async function listBillersForAdmin(categoryId: number): Promise<BillCatalogueBiller[]> {
  return db
    .select()
    .from(billCatalogueBillers)
    .where(and(eq(billCatalogueBillers.categoryId, categoryId), isNull(billCatalogueBillers.archivedAt)))
    .orderBy(asc(billCatalogueBillers.sortOrder), asc(billCatalogueBillers.id));
}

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

export async function allBillerPublicIds(categoryId: number): Promise<string[]> {
  const rows = await db
    .select({ publicId: billCatalogueBillers.publicId })
    .from(billCatalogueBillers)
    .where(eq(billCatalogueBillers.categoryId, categoryId));
  return rows.map((r) => r.publicId);
}
