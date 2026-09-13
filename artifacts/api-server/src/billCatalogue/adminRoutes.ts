/**
 * The bill catalogue's admin surface.
 *
 * Its own module rather than another few hundred lines in `routes/routes.ts`, which is already past
 * 22,000. The gates are PASSED IN: `routes.ts` owns the admin session check, the IP/User-Agent
 * binding, the refusal logging and the uniform 404, and re-deriving any of those here would be a
 * second implementation of an authorization control.
 *
 * ## Authorization
 *
 *   GET  everything                     bills.catalogue.read
 *   POST/PATCH/DELETE everything        bills.catalogue.manage
 *
 * `manage` is held by operations and super_admin. Technical holds read only — they own the provider
 * integrations and need to see a mapping to diagnose a vend, but curating the storefront is somebody
 * else's job. The UI gate is presentation only; every route below enforces its own permission.
 *
 * ## Why every write records before AND after
 *
 * The `/api/admin` audit middleware records the REQUEST — method, path, body — which answers "what
 * did they send" and not "what did it change". For a catalogue that is not enough: the interesting
 * question after an incident is "what was this product's mapping before somebody edited it", and a
 * request body containing `{ providerProductCode: "dstv79" }` does not say what it replaced.
 *
 * So each write reads the row first and calls `auditLog` with both states. Deliberately reusing the
 * existing audit trail rather than adding a catalogue-specific audit table: two audit systems is how
 * you end up checking the wrong one during an incident.
 *
 * ## Why there is no hard delete
 *
 * Archive only. A ledger row from last year names a product by its public id, and a mapping is how a
 * historic transaction's provider code was resolved. Deleting either turns a reconciliation question
 * into an unanswerable one, so `archived_at` is the strongest available action and the row survives.
 */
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
/*
 * The fallback provider's own catalogue, so a mapping can be shown against the package VTpass
 * actually publishes rather than against the primary's idea of it. Read-only here.
 */
import { getVtpassVariations, serviceIdFor } from "../billers/vtpassCatalogue.js";
import { declaredProviderEnvironment } from "../payment/config/providerEnvironment.js";
import { legacyMappingSummary } from "./legacyBridge.js";
import { resolveStorefront } from "./resolve.js";
import * as repo from "./repository.js";
import type { BillCategoryKey } from "./types.js";

export interface BillCatalogueAdminGates {
  /** The base admin gate: authenticated, admin session, IP-bound. */
  isAdmin: RequestHandler[];
  /** Builds a permission gate. Supplied by routes.ts so the one implementation is reused. */
  requirePermission: (permission: string) => RequestHandler;
  /** Records an admin action against the audit trail, with the payload we hand it. */
  auditLog: (
    req: any,
    action: string,
    targetType?: string,
    targetId?: string,
    details?: Record<string, unknown>,
  ) => Promise<void>;
  /** Resolves the acting admin, for `created_by` / `updated_by`. */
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

/* ── Validation ─────────────────────────────────────────────────────────────── */

/**
 * A public id is `[A-Za-z0-9._-]+` and nothing else.
 *
 * WIRE-CRITICAL, so the constraint is real rather than advisory: this value ends up in a URL, in a
 * ledger note, in a React key and in a request the provider validates. A space or a slash in it
 * produces a product that looks configured and is unreachable — which is the failure mode this whole
 * module exists to make impossible.
 */
const publicId = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9._-]+$/, "Only letters, digits, dot, underscore and hyphen.");

/**
 * The provider the aggregated catalogue is built from.
 *
 * `fetchFromProvider` reads 9PSB's categories and biller fields, so an `itemId` appearing in
 * `getBillerCatalogue` is a 9PSB code and can only be mapped to `psb`. Named rather than inlined so
 * the coupling is findable if that source ever changes.
 */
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

/** Every field optional, but at least one present — a PATCH that changes nothing is a mistake. */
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

/**
 * PulsePay's retail price, in naira.
 *
 * Stored as a fixed-2dp string because the column is `numeric` — passing a float would let a
 * binary-fraction artefact reach a money column. `null` is explicitly permitted and means UNPRICED,
 * which makes the product unsellable; that is the only way to un-price something once priced, so it
 * must be expressible.
 */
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
  /*
   * The same rule the database CHECK enforces, applied here so the operator gets a sentence instead
   * of a constraint-violation 500. Both, not either: the API message is for the human and the CHECK
   * is what makes it true no matter who writes to the table.
   */
  .refine((v) => (v.billerId ? !v.productId : !!v.productId), {
    message: "A mapping must name exactly one of billerId or productId.",
  })
  .refine((v) => !!(v.providerBillerId?.trim() || v.providerProductCode?.trim()), {
    message: "A mapping needs a provider biller id, a provider product code, or both.",
  });

const reorder = z.object({
  /** Ids in their new order. Positions are derived from the array, not sent. */
  ids: z.array(z.number().int().positive()).min(1).max(500),
});

/** Fields worth recording in an audit entry — not the whole row, and never the timestamps. */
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

  /* ── Reference data ──────────────────────────────────────────────────────── */

  app.get("/api/admin/bill-catalogue/categories", ...canRead, async (_req: any, res) => {
    try {
      res.json({ categories: await repo.listCategories({ includeInactive: true }) });
    } catch (err) {
      internalError(res, err);
    }
  });

  /**
   * The billers in a category, with the counts that tell an operator whether one is safe to enable.
   *
   * `productCount` and `mappedCount` together are the signal: a biller with 40 products and 3 mapped
   * is half-configured, and enabling it puts 37 packages on screen that cannot be bought. Neither
   * number is visible from the rows themselves, which is why the list computes them rather than
   * leaving it to the operator to click through.
   */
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
        /*
         * 409 rather than letting the partial unique index throw. The operator's next action differs
         * entirely — edit the existing row, or restore an archived one — and a 500 tells them
         * neither.
         */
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
        /* The fields the operator actually sent, so a no-op PATCH is distinguishable from a change. */
        changed: Object.keys(input),
      });

      res.json({ biller: after });
    } catch (err) {
      internalError(res, err);
    }
  });

  /**
   * Archive a biller. Not a delete — see the module docblock.
   *
   * Refused while it still has live products, because archiving the parent would leave them
   * orphaned in every admin list while their mappings stayed active: an operator would see the
   * biller gone and the packages still selling.
   */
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
        /* Deactivated as well as archived: an archived row must never be resolvable. */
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

  /* ── Products ────────────────────────────────────────────────────────────── */

  /**
   * A biller's configured products, alongside what the provider is currently publishing.
   *
   * Both halves in one response on purpose. `providerPackages` is how an operator adopts a bouquet
   * without retyping its slug — and `configured: false` on one of them is the only way to see that a
   * provider has started selling something we do not offer. The inverse, a configured product with
   * no provider package, is `withdrawn: true`: the provider has stopped selling it and the operator
   * needs to know before a customer finds out.
   */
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

      /*
       * ── WHAT EACH PROVIDER SAYS THE MAPPED CODE ACTUALLY IS ──────────────────
       *
       * The mapping asserts that our "DStv Compact" is 9PSB's `ng_dstv_compe36` AND VTpass's `dstv79`.
       * Nothing can verify that automatically — the two publish different names, different codes and
       * different prices for the same bouquet, and "Compact" is a prefix of "Compact Plus", so a name
       * comparison is worse than none. Since the retail price no longer has to agree with either
       * provider, price cannot cross-check it either.
       *
       * So the operator verifies it, and this is the evidence they need: for every mapped provider,
       * that provider's OWN label, code and cost, side by side. Resolved per provider rather than from
       * the primary's catalogue alone, because the whole point is to compare them.
       */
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
        // 9PSB (and anything else priced from the primary catalogue we already fetched).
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
            /* The provider's live figure — PulsePay's COST, for the admin's own eyes. Never stored. */
            providerAmount: cost,
            providerLabel: pkg?.label ?? null,
            /*
             * Margin at the PRIMARY provider, computed for the operator rather than left as mental
             * arithmetic beside two numbers. Negative is the case worth seeing: it means the retail
             * price is below what this provider charges us, so every sale loses money.
             */
            margin: retail !== null && cost !== null ? Number((retail - cost).toFixed(2)) : null,
            /*
             * The whole reason a product can be listed and yet unsellable. Surfaced explicitly so
             * the screen can say so instead of an operator wondering why nothing is selling.
             */
            purchasable: retail !== null,
            withdrawn: providerCatalogue !== null && !pkg,
            mappings: mappings.filter((m) => m.productId === p.id),
            /*
             * One entry per mapped provider, carrying THAT provider's own label, code and cost. The
             * operator compares them to confirm both really are the same bouquet; nothing here assumes
             * two similarly named packages are identical.
             */
            providerIdentities: identities,
            /* Cable needs a mapping for every provider expected to serve it, or it cannot be vended. */
            mappedProviders: identities.map((i) => i.provider),
          };
        })),
        billerMappings: mappings.filter((m) => m.billerId === id),
        /** What the provider offers, so a package can be adopted rather than retyped. */
        providerPackages: providerPackages.map((pkg) => ({
          publicId: pkg.planName,
          label: pkg.label,
          displayName: pkg.displayName ?? null,
          amount: pkg.amount,
          providerProductCode: pkg.itemId ?? null,
          configured: configuredIds.has(pkg.planName.toLowerCase()),
        })),
        /** Null when the provider could not be reached — distinct from "it offers nothing". */
        providerAvailable: providerCatalogue !== null,
        /*
         * WHICH environment these provider prices came from.
         *
         * Every figure on this screen is read live from a provider at request time, and on a sandbox
         * the figures can be years out of date — VTpass's sandbox prices DStv Compact at ₦7,900, a
         * price DStv last charged some time ago. An operator setting a customer price against those
         * numbers needs to know they are not today's, and the screen cannot tell them if the server
         * does not say. Reported rather than inferred from a hostname, so it matches what the
         * provider chain actually does.
         */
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
        /*
         * Electricity. The customer names the amount, so a package here would be fiction the
         * storefront deliberately drops — better to refuse it than to accept a row that never
         * renders.
         */
        res.status(409).json({
          message: "This biller takes a customer-entered amount, so it has no packages.",
        });
        return;
      }

      /*
       * The slug is normalised, not merely validated.
       *
       * `slugifyPlanName` is what produced every existing product id and what `resolveCataloguePrice`
       * matches on. An operator typing "Compact Plus" must get `compact-plus`, or their product will
       * never match a provider package and will look mysteriously unpriceable.
       */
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

      /*
       * ── ADOPTING A PACKAGE RECORDS WHICH PACKAGE WAS ADOPTED ──────────────────
       *
       * "Offer" used to create the product and nothing else, so pressing it on a bouquet the
       * provider was publishing produced a row that could never be sold even once it was priced:
       * cable REQUIRES an explicit product-level mapping, and `resolveBillsItemId` refuses without
       * one. The operator was left to re-find the same package in a second step and paste its code
       * by hand — the step where a wrong bouquet gets chosen, and the one that had left fourteen
       * packages unmapped.
       *
       * This is not an inference. The vend path already requires
       * `slugifyPlanName(our public_id) === the provider package's planName` (or it refuses
       * PRODUCT_WITHDRAWN), so the item whose code is recorded here is the same item the resolver
       * would insist on anyway. Only the PRIMARY provider's catalogue is consulted; a fallback
       * provider publishes different codes under different names and its identity stays a human
       * decision.
       *
       * Fails closed rather than guessing: no match, no `itemId`, or MORE THAN ONE package sharing
       * the slug, and the product is created unmapped exactly as before. Ambiguity is the case where
       * choosing for the operator would be choosing wrong.
       */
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
          /*
           * Its own audit action, distinct from the one the mapping route below writes.
           *
           * An upsert is an operator deciding what a product IS at a provider, and it supersedes a
           * predecessor inside a transaction. This is a code recorded alongside the package it was
           * adopted from: no predecessor, no separate decision. Auditing them as the same event
           * would hide which mappings a human actually chose — the exact question a wrong-bouquet
           * complaint has to answer.
           */
          await auditLog(
            req,
            "BILL_CATALOGUE_MAPPING_ADOPTED",
            "bill_catalogue_provider_mapping",
            String(mapping!.id),
            { before: null, after: auditable(mapping!), productId: created!.id },
          );
        }
      } catch (err) {
        /*
         * The product exists and is the thing the operator asked for; losing its mapping is
         * recoverable by hand, losing the product is not. Logged loudly because an operator who
         * expected a mapping needs to know they have to add one.
         */
        console.error(
          `[BillCatalogue] product ${created!.id} (${normalised}) was created but its provider ` +
            `mapping could not be recorded — map it by hand:`,
          err,
        );
      }

      res.status(201).json({
        product: created,
        normalisedPublicId: normalised,
        /* So the console can say which code it recorded, rather than the operator having to check. */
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

      /*
       * Its mappings are deactivated with it. Left active they would satisfy the partial unique
       * index and block a replacement product from being mapped at the same provider — an operator
       * would archive a bouquet, re-create it, and be told the mapping already exists.
       */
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

  /**
   * Reorder a biller's packages.
   *
   * Positions are derived from the array index rather than sent per row, so the request cannot
   * describe two products at position 3. Written in one transaction: a half-applied reorder is a
   * list in an order nobody chose.
   */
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
        /*
         * Refused rather than ignored. A request naming another biller's product is a client bug,
         * and silently dropping it would reorder some of the list and leave the operator to work out
         * why the rest did not move.
         */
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

  /* ── Provider mappings ───────────────────────────────────────────────────── */

  /**
   * Create or replace the mapping for one (provider, target) pair.
   *
   * Upsert rather than POST-then-PATCH because there can only ever be one active mapping per pair —
   * the partial unique index says so — and making the client discover whether to create or update
   * would be asking it to guess at a fact the server owns. The superseded row is DEACTIVATED, not
   * deleted: it is how a historic transaction's provider code was resolved.
   */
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

  /** Deactivate a mapping. Same reasoning as archiving: the row survives. */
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

  /* ── Diagnostics ─────────────────────────────────────────────────────────── */

  /**
   * The storefront exactly as a customer would receive it.
   *
   * The same `resolveStorefront` the customer route calls — not a re-render of the admin rows. A
   * preview built from the admin's own data would confirm what the operator just typed and prove
   * nothing about what a customer sees, which is the only question a preview is for.
   */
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

  /**
   * What the legacy `bills_product_map_*` blobs still say.
   *
   * Read-only. It exists so an operator can see what a product currently resolves through BEFORE
   * they map it here — adopting a mapping blind is how a working product becomes a broken one. The
   * old `PUT /api/admin/bills/mapping` endpoint keeps working and stays authoritative for anything
   * this catalogue has not mapped.
   */
  app.get("/api/admin/bill-catalogue/legacy-mappings", ...canRead, async (_req: any, res) => {
    try {
      res.json({ mappings: await legacyMappingSummary() });
    } catch (err) {
      internalError(res, err);
    }
  });

  /**
   * Search across the whole catalogue, for an operator who knows a name and not a category.
   *
   * One query with a join rather than fetching every biller and filtering in JS: the point of a
   * search box is that it stays usable as the catalogue grows.
   */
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
