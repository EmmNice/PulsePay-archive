import type { Express, RequestHandler } from "express";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod/v4";
import {
  billCatalogueBillers,
  billCatalogueCategories,
  billCatalogueProducts,
  billCatalogueProviderMappings,
  BILL_CATALOGUE_PROVIDERS,
} from "@workspace/db";
import { db } from "../db.js";
import { getBillerCatalogue, slugifyPlanName } from "../billerCatalogue.js";
import { getVtpassVariations, serviceIdFor } from "../billers/vtpassCatalogue.js";
import { declaredProviderEnvironment } from "../payment/config/providerEnvironment.js";
import { legacyMappingSummary } from "./legacyBridge.js";
import { resolveStorefront } from "./resolve.js";
import * as repo from "./repository.js";
import type { BillCategoryKey } from "./types.js";

export interface BillCatalogueAdminGates {
  isAdmin: RequestHandler[];
  requirePermission: (permission: string) => RequestHandler;
  auditLog: (
    req: any,
    action: string,
    targetType?: string,
    targetId?: string,
    details?: Record<string, unknown>,
  ) => Promise<void>;
  actor: (req: any) => Promise<{ id: string; email: string | null }>;
}

function internalError(res: any, err: any): void {
  console.error("[billCatalogue:admin]", err?.stack ?? err?.message ?? err);
  res.status(500).json({ message: "Something went wrong." });
}

function badRequest(res: any, err: unknown): void {
  const issues = err instanceof z.ZodError ? err.issues : undefined;
  res.status(400).json({ message: "Validation failed", errors: issues });
}

const publicId = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9._-]+$/, "Only letters, digits, dot, underscore and hyphen.");

const PRIMARY_BILL_PROVIDER = "psb" as const;

const billerCreate = z.object({
  categoryKey: z.enum(["cable", "electricity"]),
  publicId: publicId.max(60),
  displayName: z.string().trim().min(1).max(120),
  description: z.string().trim().max(400).nullish(),
  hint: z.string().trim().max(200).nullish(),
  customerIdLabel: z.string().trim().max(80).nullish(),
  amountIsUserEntered: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
  isActive: z.boolean().optional(),
  isFeatured: z.boolean().optional(),
});

const billerPatch = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(400).nullish(),
    hint: z.string().trim().max(200).nullish(),
    customerIdLabel: z.string().trim().max(80).nullish(),
    amountIsUserEntered: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(100_000).optional(),
    isActive: z.boolean().optional(),
    isFeatured: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "No fields to update." });

const retailAmount = z
  .number()
  .positive({ message: "A retail price must be greater than zero." })
  .max(10_000_000)
  .nullable()
  .transform((v) => (v === null ? null : v.toFixed(2)));

const productCreate = z.object({
  billerId: z.number().int().positive(),
  publicId,
  displayName: z.string().trim().min(1).max(160),
  description: z.string().trim().max(400).nullish(),
  retailAmount: retailAmount.optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
  isActive: z.boolean().optional(),
  isFeatured: z.boolean().optional(),
});

const productPatch = z
  .object({
    displayName: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(400).nullish(),
    retailAmount: retailAmount.optional(),
    sortOrder: z.number().int().min(0).max(100_000).optional(),
    isActive: z.boolean().optional(),
    isFeatured: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "No fields to update." });

const mappingUpsert = z
  .object({
    provider: z.enum(BILL_CATALOGUE_PROVIDERS),
    billerId: z.number().int().positive().nullish(),
    productId: z.number().int().positive().nullish(),
    providerBillerId: z.string().trim().max(120).nullish(),
    providerProductCode: z.string().trim().max(120).nullish(),
    priority: z.number().int().min(1).max(1000).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => (v.billerId ? !v.productId : !!v.productId), {
    message: "A mapping must name exactly one of billerId or productId.",
  })
  .refine((v) => !!(v.providerBillerId?.trim() || v.providerProductCode?.trim()), {
    message: "A mapping needs a provider biller id, a provider product code, or both.",
  });

const reorder = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(500),
});

function auditable<T extends Record<string, any>>(row: T | null): Record<string, unknown> | null {
  if (!row) return null;
  const {
    createdAt: _c,
    updatedAt: _u,
    createdBy: _cb,
    updatedBy: _ub,
    ...rest
  } = row as Record<string, any>;
  return rest;
}

export function registerBillCatalogueAdminRoutes(app: Express, gates: BillCatalogueAdminGates): void {
  const { isAdmin, requirePermission, auditLog, actor } = gates;

  const canRead = [...isAdmin, requirePermission("bills.catalogue.read")];
  const canManage = [...isAdmin, requirePermission("bills.catalogue.manage")];

  app.get("/api/admin/bill-catalogue/categories", ...canRead, async (_req: any, res) => {
    try {
      res.json({ categories: await repo.listCategories({ includeInactive: true }) });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.get("/api/admin/bill-catalogue/billers", ...canRead, async (req: any, res) => {
    try {
      const key = String(req.query?.category ?? "").toLowerCase();
      const category = await repo.categoryByKey(key);
      if (!category) {
        res.status(404).json({ message: "Unknown category." });
        return;
      }

      const billers = await repo.listBillersForAdmin(category.id);
      const withCounts = await Promise.all(
        billers.map(async (b) => {
          const products = await repo.listProductsForAdmin(b.id);
          return {
            ...b,
            productCount: products.length,
            activeProductCount: products.filter((p) => p.isActive).length,
            mappedCount: await repo.mappedProductCount(b.id),
          };
        }),
      );

      res.json({ category, billers: withCounts });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.post("/api/admin/bill-catalogue/billers", ...canManage, async (req: any, res) => {
    let input: z.infer<typeof billerCreate>;
    try {
      input = billerCreate.parse(req.body);
    } catch (err) {
      badRequest(res, err);
      return;
    }

    try {
      const category = await repo.categoryByKey(input.categoryKey);
      if (!category) {
        res.status(404).json({ message: "Unknown category." });
        return;
      }

      const clash = await repo.billerByPublicId(category.id, input.publicId);
      if (clash) {
        res.status(409).json({
          message: `A biller with the id "${clash.publicId}" already exists in this category.`,
          existingId: clash.id,
        });
        return;
      }

      const who = await actor(req);
      const [created] = await db
        .insert(billCatalogueBillers)
        .values({
          categoryId: category.id,
          publicId: input.publicId,
          displayName: input.displayName,
          description: input.description ?? null,
          hint: input.hint ?? null,
          customerIdLabel: input.customerIdLabel ?? null,
          amountIsUserEntered: input.amountIsUserEntered ?? false,
          sortOrder: input.sortOrder ?? 0,
          isActive: input.isActive ?? true,
          isFeatured: input.isFeatured ?? false,
          createdBy: who.id,
          updatedBy: who.id,
        })
        .returning();

      await auditLog(req, "BILL_CATALOGUE_BILLER_CREATE", "bill_catalogue_biller", String(created!.id), {
        before: null,
        after: auditable(created!),
      });

      res.status(201).json({ biller: created });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.patch("/api/admin/bill-catalogue/billers/:id", ...canManage, async (req: any, res) => {
    let input: z.infer<typeof billerPatch>;
    try {
      input = billerPatch.parse(req.body);
    } catch (err) {
      badRequest(res, err);
      return;
    }

    try {
      const id = Number(req.params.id);
      const before = await repo.billerById(id);
      if (!before || before.archivedAt) {
        res.status(404).json({ message: "Unknown biller." });
        return;
      }

      const who = await actor(req);
      const [after] = await db
        .update(billCatalogueBillers)
        .set({ ...input, updatedBy: who.id, updatedAt: new Date() })
        .where(eq(billCatalogueBillers.id, id))
        .returning();

      await auditLog(req, "BILL_CATALOGUE_BILLER_UPDATE", "bill_catalogue_biller", String(id), {
        before: auditable(before),
        after: auditable(after!),
        changed: Object.keys(input),
      });

      res.json({ biller: after });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.post("/api/admin/bill-catalogue/billers/:id/archive", ...canManage, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const before = await repo.billerById(id);
      if (!before || before.archivedAt) {
        res.status(404).json({ message: "Unknown biller." });
        return;
      }

      const live = await repo.listProductsForAdmin(id);
      if (live.length > 0) {
        res.status(409).json({
          message: `Archive or move its ${live.length} package(s) first.`,
          productCount: live.length,
        });
        return;
      }

      const who = await actor(req);
      const [after] = await db
        .update(billCatalogueBillers)
        .set({ archivedAt: new Date(), isActive: false, updatedBy: who.id, updatedAt: new Date() })
        .where(eq(billCatalogueBillers.id, id))
        .returning();

      await auditLog(req, "BILL_CATALOGUE_BILLER_ARCHIVE", "bill_catalogue_biller", String(id), {
        before: auditable(before),
        after: auditable(after!),
      });

      res.json({ biller: after });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.get("/api/admin/bill-catalogue/billers/:id/products", ...canRead, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const biller = await repo.billerById(id);
      if (!biller || biller.archivedAt) {
        res.status(404).json({ message: "Unknown biller." });
        return;
      }

      const category = (await repo.listCategories({ includeInactive: true })).find(
        (c) => c.id === biller.categoryId,
      );
      const kind = (category?.key ?? "cable") as BillCategoryKey;

      const [products, mappings, providerCatalogue] = await Promise.all([
        repo.listProductsForAdmin(id),
        repo.mappingsForBiller(id),
        getBillerCatalogue(kind).catch(() => null),
      ]);

      const providerBiller =
        providerCatalogue?.billers.find((b) => b.id.toLowerCase() === biller.publicId.toLowerCase()) ?? null;
      const providerPackages = providerBiller?.packages ?? [];
      const configuredIds = new Set(products.map((p) => p.publicId.toLowerCase()));

      const identityFor = async (m: (typeof mappings)[number]) => {
        const code = m.providerProductCode?.trim() || null;
        if (!code) return { provider: m.provider, providerProductCode: null, providerName: null, providerCost: null, found: false };
        if (m.provider === "vtpass") {
          const svc = m.providerBillerId?.trim() || serviceIdFor("cable", biller.publicId) || "";
          const variations = svc ? await getVtpassVariations(svc).catch(() => []) : [];
          const hit = variations.find((v) => v.variation_code === code.split(":").pop());
          return {
            provider: m.provider,
            providerProductCode: code,
            providerName: hit?.name ?? null,
            providerCost: hit ? Number.parseFloat(String(hit.variation_amount)) : null,
            found: Boolean(hit),
          };
        }
        const hit = providerPackages.find((x) => (x.itemId ?? "") === code);
        return {
          provider: m.provider,
          providerProductCode: code,
          providerName: hit?.label ?? hit?.displayName ?? null,
          providerCost: hit?.amount ?? null,
          found: Boolean(hit),
        };
      };

      res.json({
        biller,
        products: await Promise.all(products.map(async (p) => {
          const pkg = providerPackages.find((x) => x.planName.toLowerCase() === p.publicId.toLowerCase());
          const retail = p.retailAmount === null ? null : Number.parseFloat(String(p.retailAmount));
          const cost = pkg?.amount ?? null;
          const productMappings = mappings.filter((m) => m.productId === p.id && m.isActive);
          const identities = await Promise.all(productMappings.map(identityFor));
          return {
            ...p,
            providerAmount: cost,
            providerLabel: pkg?.label ?? null,
            margin: retail !== null && cost !== null ? Number((retail - cost).toFixed(2)) : null,
            purchasable: retail !== null,
            withdrawn: providerCatalogue !== null && !pkg,
            mappings: mappings.filter((m) => m.productId === p.id),
            providerIdentities: identities,
            mappedProviders: identities.map((i) => i.provider),
          };
        })),
        billerMappings: mappings.filter((m) => m.billerId === id),
        providerPackages: providerPackages.map((pkg) => ({
          publicId: pkg.planName,
          label: pkg.label,
          displayName: pkg.displayName ?? null,
          amount: pkg.amount,
          providerProductCode: pkg.itemId ?? null,
          configured: configuredIds.has(pkg.planName.toLowerCase()),
        })),
        providerAvailable: providerCatalogue !== null,
        providerEnvironment: declaredProviderEnvironment(),
      });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.post("/api/admin/bill-catalogue/products", ...canManage, async (req: any, res) => {
    let input: z.infer<typeof productCreate>;
    try {
      input = productCreate.parse(req.body);
    } catch (err) {
      badRequest(res, err);
      return;
    }

    try {
      const biller = await repo.billerById(input.billerId);
      if (!biller || biller.archivedAt) {
        res.status(404).json({ message: "Unknown biller." });
        return;
      }
      if (biller.amountIsUserEntered) {
        res.status(409).json({
          message: "This biller takes a customer-entered amount, so it has no packages.",
        });
        return;
      }

      const normalised = slugifyPlanName(input.publicId);
      if (!normalised) {
        res.status(400).json({ message: "That id does not reduce to a usable slug." });
        return;
      }

      const clash = await repo.productByPublicId(biller.id, normalised);
      if (clash) {
        res.status(409).json({
          message: `A package with the id "${clash.publicId}" already exists for this biller.`,
          existingId: clash.id,
        });
        return;
      }

      const who = await actor(req);
      const [created] = await db
        .insert(billCatalogueProducts)
        .values({
          billerId: biller.id,
          publicId: normalised,
          displayName: input.displayName,
          description: input.description ?? null,
          retailAmount: input.retailAmount ?? null,
          sortOrder: input.sortOrder ?? 0,
          isActive: input.isActive ?? true,
          isFeatured: input.isFeatured ?? false,
          createdBy: who.id,
          updatedBy: who.id,
        })
        .returning();

      await auditLog(req, "BILL_CATALOGUE_PRODUCT_CREATE", "bill_catalogue_product", String(created!.id), {
        before: null,
        after: auditable(created!),
      });

      let mappedTo: string | null = null;
      try {
        const category = (await repo.listCategories({ includeInactive: true })).find(
          (c) => c.id === biller.categoryId,
        );
        const catalogue = await getBillerCatalogue((category?.key ?? "cable") as BillCategoryKey).catch(
          () => null,
        );
        const providerBiller =
          catalogue?.billers.find((b) => b.id.toLowerCase() === biller.publicId.toLowerCase()) ?? null;
        const matches = (providerBiller?.packages ?? []).filter(
          (p) => p.planName.toLowerCase() === normalised.toLowerCase() && (p.itemId ?? "").trim(),
        );
        const code = matches.length === 1 ? matches[0]!.itemId!.trim() : null;
        if (code) {
          const [mapping] = await db
            .insert(billCatalogueProviderMappings)
            .values({
              provider: PRIMARY_BILL_PROVIDER,
              productId: created!.id,
              providerProductCode: code,
              priority: 100,
              isActive: true,
              createdBy: who.id,
              updatedBy: who.id,
            })
            .returning();
          mappedTo = code;
          await auditLog(
            req,
            "BILL_CATALOGUE_MAPPING_ADOPTED",
            "bill_catalogue_provider_mapping",
            String(mapping!.id),
            { before: null, after: auditable(mapping!), productId: created!.id },
          );
        }
      } catch (err) {
        console.error(
          `[BillCatalogue] product ${created!.id} (${normalised}) was created but its provider ` +
            `mapping could not be recorded — map it by hand:`,
          err,
        );
      }

      res.status(201).json({
        product: created,
        normalisedPublicId: normalised,
        mappedProviderProductCode: mappedTo,
      });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.patch("/api/admin/bill-catalogue/products/:id", ...canManage, async (req: any, res) => {
    let input: z.infer<typeof productPatch>;
    try {
      input = productPatch.parse(req.body);
    } catch (err) {
      badRequest(res, err);
      return;
    }

    try {
      const id = Number(req.params.id);
      const before = await repo.productById(id);
      if (!before || before.archivedAt) {
        res.status(404).json({ message: "Unknown package." });
        return;
      }

      const who = await actor(req);
      const [after] = await db
        .update(billCatalogueProducts)
        .set({ ...input, updatedBy: who.id, updatedAt: new Date() })
        .where(eq(billCatalogueProducts.id, id))
        .returning();

      await auditLog(req, "BILL_CATALOGUE_PRODUCT_UPDATE", "bill_catalogue_product", String(id), {
        before: auditable(before),
        after: auditable(after!),
        changed: Object.keys(input),
      });

      res.json({ product: after });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.post("/api/admin/bill-catalogue/products/:id/archive", ...canManage, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const before = await repo.productById(id);
      if (!before || before.archivedAt) {
        res.status(404).json({ message: "Unknown package." });
        return;
      }

      const who = await actor(req);
      const [after] = await db
        .update(billCatalogueProducts)
        .set({ archivedAt: new Date(), isActive: false, updatedBy: who.id, updatedAt: new Date() })
        .where(eq(billCatalogueProducts.id, id))
        .returning();

      await db
        .update(billCatalogueProviderMappings)
        .set({ isActive: false, updatedBy: who.id, updatedAt: new Date() })
        .where(
          and(
            eq(billCatalogueProviderMappings.productId, id),
            eq(billCatalogueProviderMappings.isActive, true),
          ),
        );

      await auditLog(req, "BILL_CATALOGUE_PRODUCT_ARCHIVE", "bill_catalogue_product", String(id), {
        before: auditable(before),
        after: auditable(after!),
        mappingsDeactivated: true,
      });

      res.json({ product: after });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.post("/api/admin/bill-catalogue/billers/:id/reorder", ...canManage, async (req: any, res) => {
    let input: z.infer<typeof reorder>;
    try {
      input = reorder.parse(req.body);
    } catch (err) {
      badRequest(res, err);
      return;
    }

    try {
      const billerId = Number(req.params.id);
      const biller = await repo.billerById(billerId);
      if (!biller || biller.archivedAt) {
        res.status(404).json({ message: "Unknown biller." });
        return;
      }

      const existing = await repo.listProductsForAdmin(billerId);
      const owned = new Set(existing.map((p) => p.id));
      const foreign = input.ids.filter((id) => !owned.has(id));
      if (foreign.length > 0) {
        res.status(400).json({
          message: "Every id must belong to this biller.",
          foreignIds: foreign,
        });
        return;
      }

      const who = await actor(req);
      await db.transaction(async (tx) => {
        for (const [index, id] of input.ids.entries()) {
          await tx
            .update(billCatalogueProducts)
            .set({ sortOrder: (index + 1) * 10, updatedBy: who.id, updatedAt: new Date() })
            .where(eq(billCatalogueProducts.id, id));
        }
      });

      await auditLog(req, "BILL_CATALOGUE_PRODUCT_REORDER", "bill_catalogue_biller", String(billerId), {
        before: existing.map((p) => ({ id: p.id, sortOrder: p.sortOrder })),
        after: input.ids.map((id, i) => ({ id, sortOrder: (i + 1) * 10 })),
      });

      res.json({ products: await repo.listProductsForAdmin(billerId) });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.put("/api/admin/bill-catalogue/mappings", ...canManage, async (req: any, res) => {
    let input: z.infer<typeof mappingUpsert>;
    try {
      input = mappingUpsert.parse(req.body);
    } catch (err) {
      badRequest(res, err);
      return;
    }

    try {
      if (input.productId) {
        const product = await repo.productById(input.productId);
        if (!product || product.archivedAt) {
          res.status(404).json({ message: "Unknown package." });
          return;
        }
      } else if (input.billerId) {
        const biller = await repo.billerById(input.billerId);
        if (!biller || biller.archivedAt) {
          res.status(404).json({ message: "Unknown biller." });
          return;
        }
      }

      const who = await actor(req);
      const target = input.productId
        ? and(
            eq(billCatalogueProviderMappings.provider, input.provider),
            eq(billCatalogueProviderMappings.productId, input.productId),
            eq(billCatalogueProviderMappings.isActive, true),
          )
        : and(
            eq(billCatalogueProviderMappings.provider, input.provider),
            eq(billCatalogueProviderMappings.billerId, input.billerId!),
            eq(billCatalogueProviderMappings.isActive, true),
          );

      const result = await db.transaction(async (tx) => {
        const [before] = await tx.select().from(billCatalogueProviderMappings).where(target);

        if (before) {
          await tx
            .update(billCatalogueProviderMappings)
            .set({ isActive: false, updatedBy: who.id, updatedAt: new Date() })
            .where(eq(billCatalogueProviderMappings.id, before.id));
        }

        const [after] = await tx
          .insert(billCatalogueProviderMappings)
          .values({
            provider: input.provider,
            billerId: input.billerId ?? null,
            productId: input.productId ?? null,
            providerBillerId: input.providerBillerId?.trim() || null,
            providerProductCode: input.providerProductCode?.trim() || null,
            priority: input.priority ?? 100,
            isActive: input.isActive ?? true,
            createdBy: who.id,
            updatedBy: who.id,
          })
          .returning();

        return { before: before ?? null, after: after! };
      });

      await auditLog(
        req,
        "BILL_CATALOGUE_MAPPING_UPSERT",
        "bill_catalogue_provider_mapping",
        String(result.after.id),
        { before: auditable(result.before), after: auditable(result.after) },
      );

      res.json({ mapping: result.after, supersededId: result.before?.id ?? null });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.delete("/api/admin/bill-catalogue/mappings/:id", ...canManage, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const before = await repo.mappingById(id);
      if (!before || !before.isActive) {
        res.status(404).json({ message: "Unknown mapping." });
        return;
      }

      const who = await actor(req);
      const [after] = await db
        .update(billCatalogueProviderMappings)
        .set({ isActive: false, updatedBy: who.id, updatedAt: new Date() })
        .where(eq(billCatalogueProviderMappings.id, id))
        .returning();

      await auditLog(req, "BILL_CATALOGUE_MAPPING_DEACTIVATE", "bill_catalogue_provider_mapping", String(id), {
        before: auditable(before),
        after: auditable(after!),
      });

      res.json({ mapping: after });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.get("/api/admin/bill-catalogue/preview", ...canRead, async (req: any, res) => {
    try {
      const kind = String(req.query?.category ?? "").toLowerCase();
      if (kind !== "cable" && kind !== "electricity") {
        res.status(400).json({ message: "category must be 'cable' or 'electricity'." });
        return;
      }
      res.json(await resolveStorefront(kind));
    } catch (err) {
      internalError(res, err);
    }
  });

  app.get("/api/admin/bill-catalogue/legacy-mappings", ...canRead, async (_req: any, res) => {
    try {
      res.json({ mappings: await legacyMappingSummary() });
    } catch (err) {
      internalError(res, err);
    }
  });

  app.get("/api/admin/bill-catalogue/search", ...canRead, async (req: any, res) => {
    try {
      const q = String(req.query?.q ?? "").trim();
      if (q.length < 2) {
        res.status(400).json({ message: "Search for at least two characters." });
        return;
      }
      const like = `%${q.toLowerCase()}%`;

      const products = await db
        .select({
          productId: billCatalogueProducts.id,
          productPublicId: billCatalogueProducts.publicId,
          productDisplayName: billCatalogueProducts.displayName,
          productIsActive: billCatalogueProducts.isActive,
          billerId: billCatalogueBillers.id,
          billerPublicId: billCatalogueBillers.publicId,
          billerDisplayName: billCatalogueBillers.displayName,
          categoryKey: billCatalogueCategories.key,
        })
        .from(billCatalogueProducts)
        .innerJoin(billCatalogueBillers, eq(billCatalogueProducts.billerId, billCatalogueBillers.id))
        .innerJoin(billCatalogueCategories, eq(billCatalogueBillers.categoryId, billCatalogueCategories.id))
        .where(
          sql`${billCatalogueProducts.archivedAt} IS NULL
              AND ${billCatalogueBillers.archivedAt} IS NULL
              AND (lower(${billCatalogueProducts.displayName}) LIKE ${like}
                   OR lower(${billCatalogueProducts.publicId}) LIKE ${like}
                   OR lower(${billCatalogueBillers.displayName}) LIKE ${like}
                   OR lower(${billCatalogueBillers.publicId}) LIKE ${like})`,
        )
        .limit(100);

      res.json({ products });
    } catch (err) {
      internalError(res, err);
    }
  });
}
