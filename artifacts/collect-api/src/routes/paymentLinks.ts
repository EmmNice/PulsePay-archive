/**
 * Payment link routes.
 *
 * A payment link is a reusable, shareable request for payment — a merchant creates one,
 * a payer opens it. This file builds the merchant-facing CRUD and a PUBLIC read that a
 * checkout page renders from.
 *
 * WHAT IS DEFERRED, AND WHY IT IS NOT HERE YET
 *
 *   Turning a link into a payment — the public "pay this link" action — creates a payment
 *   and a virtual account, which is a state change on an UNAUTHENTICATED surface. The
 *   idempotency middleware keys on the tenant, and a public request has none, so that
 *   flow needs a different dedupe design (a per-link, per-session key, or a short-lived
 *   reservation) rather than the header scheme. Rather than ship a public mutation with
 *   weaker double-submit protection than every authenticated one has, the create-from-
 *   link action is deferred to the checkout frontend work in Phase 7's continuation and
 *   recorded in HANDOFF.md. The public READ below is complete and lets a checkout page
 *   render the link's terms.
 */
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { type CurrencyCode, fromStoredMinor, isCurrencyCode, toStoredMinor } from "../money/index.js";
import * as schema from "../db/schema/index.js";
import { assertCurrencyEnabled } from "../payments/capability.js";
import { newPublicId } from "../db/ids.js";
import { errors } from "../http/errors.js";
import { type RequestContext, created, ok, requireActor } from "../http/pipeline.js";
import type { RouteDefinition } from "../http/router.js";

export const createPaymentLinkSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().max(1000).optional(),
    // NULL means the payer chooses the amount. Represented as an explicit absence rather
    // than a zero, which would be a free payment.
    amount: z.number().int().positive().max(1_000_000_000_00).optional(),
    currency: z.string().length(3).toUpperCase(),
    slug: z
      .string()
      .trim()
      .min(3)
      .max(64)
      // URL-safe, because the slug goes in a shareable link. A slug with a space or a
      // slash would break the URL or, worse, be silently re-encoded into something else.
      .regex(/^[a-z0-9-]+$/, "A slug may contain lowercase letters, numbers and hyphens.")
      .optional(),
    maxUses: z.number().int().positive().max(1_000_000).optional(),
    expiresInSeconds: z.number().int().min(60).max(60 * 60 * 24 * 365).optional(),
  })
  .strict();

type CreatePaymentLinkInput = z.infer<typeof createPaymentLinkSchema>;

interface PaymentLinkResource {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string | null;
  readonly amount: number | null;
  readonly currency: string;
  readonly isActive: boolean;
  readonly maxUses: number | null;
  readonly useCount: number;
  readonly expiresAt: string | null;
  readonly createdAt: string;
}

function serialise(row: typeof schema.paymentLinks.$inferSelect): PaymentLinkResource {
  const currency = row.currency as CurrencyCode;
  return {
    id: row.publicId,
    slug: row.slug,
    title: row.title,
    description: row.description,
    amount: row.amountMinor === null ? null : fromStoredMinor(row.amountMinor, currency).minor,
    currency: row.currency,
    isActive: row.isActive,
    maxUses: row.maxUses,
    useCount: row.useCount,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export const createPaymentLinkRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/payment_links",
  permission: "payment_links:write",
  idempotency: { scope: "payment_links.create" },
  async handler(context) {
    const { tenant, actor } = requireActor(context);
    const input = context.body as CreatePaymentLinkInput;

    if (!isCurrencyCode(input.currency)) {
      throw errors.validation(`${input.currency} is not a supported currency.`);
    }
    const currency = input.currency;

    // A link is a template for a future collection, so a link in a currency the platform
    // has not enabled is refused up front rather than becoming a link that can never be
    // paid. Enablement is read from `currency_config`, not hard-coded.
    await assertCurrencyEnabled(context.deps, currency);

    // A slug is generated when the merchant does not supply one, so a link is always
    // shareable. The generated form is collision-resistant; a supplied one is unique per
    // business and environment, enforced below.
    const slug = input.slug ?? newPublicId("paymentLink").replace("lnk_", "");

    const createdBy = actor.kind === "business_user" ? actor.businessUserId : null;

    const link = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const inserted = await tx
        .insert(schema.paymentLinks)
        .values({
          publicId: newPublicId("paymentLink"),
          businessId: tenant.businessId,
          environment: tenant.environment,
          slug,
          title: input.title,
          description: input.description ?? null,
          amountMinor: input.amount ? toStoredMinor(fromStoredMinor(input.amount, currency)) : null,
          currency,
          collectFields: {},
          isActive: true,
          maxUses: input.maxUses ?? null,
          expiresAt: input.expiresInSeconds
            ? new Date(context.deps.now().getTime() + input.expiresInSeconds * 1000)
            : null,
          createdBy,
        })
        .returning();
      return inserted[0]!;
    });

    return created({ paymentLink: serialise(link) });
  },
};

export const getPaymentLinkRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/payment_links/:linkId",
  permission: "payment_links:read",
  async handler(context) {
    const { tenant } = requireActor(context);
    const row = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .select()
        .from(schema.paymentLinks)
        .where(eq(schema.paymentLinks.publicId, context.params.linkId!))
        .limit(1);
      return rows[0] ?? null;
    });
    if (!row) throw errors.notFound("Payment link");
    return ok({ paymentLink: serialise(row) });
  },
};

export const listPaymentLinksRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/payment_links",
  permission: "payment_links:read",
  async handler(context) {
    const { tenant } = requireActor(context);
    const rawLimit = context.request.query.get("limit");
    const limit = rawLimit ? Math.min(Math.max(Number(rawLimit), 1), 100) : 25;

    const links = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .select()
        .from(schema.paymentLinks)
        .orderBy(desc(schema.paymentLinks.id))
        .limit(limit);
      return rows.map(serialise);
    });
    return ok({ paymentLinks: links, hasMore: links.length === limit });
  },
};

/**
 * The public view a checkout page renders from.
 *
 * Unauthenticated: a payer following a shared link has no credential, and the slug is the
 * capability. It exposes only the link's terms — title, amount, currency, the merchant's
 * name — and never the merchant's internal state, its other links, or how many times this
 * one has been used, which is commercial information a payer has no need for.
 *
 * A slug can repeat across merchants (it is unique per business, not globally), so this
 * resolves by the GLOBALLY-unique public id rather than the slug. A public-facing link
 * therefore carries the id; the slug is the merchant's own handle for it.
 */
export const resolvePaymentLinkRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/links/:linkId",
  permission: null,
  publicReason: "A payer following a shared link has no credential; the link id is the capability.",
  async handler(context) {
    const view = await context.deps.db.withService(async ({ tx }) => {
      const rows = await tx
        .select({
          publicId: schema.paymentLinks.publicId,
          title: schema.paymentLinks.title,
          description: schema.paymentLinks.description,
          amountMinor: schema.paymentLinks.amountMinor,
          currency: schema.paymentLinks.currency,
          isActive: schema.paymentLinks.isActive,
          maxUses: schema.paymentLinks.maxUses,
          useCount: schema.paymentLinks.useCount,
          expiresAt: schema.paymentLinks.expiresAt,
          merchantName: schema.businesses.legalName,
        })
        .from(schema.paymentLinks)
        .innerJoin(schema.businesses, eq(schema.businesses.id, schema.paymentLinks.businessId))
        .where(eq(schema.paymentLinks.publicId, context.params.linkId!))
        .limit(1);

      const link = rows[0];
      if (!link) return null;

      // A spent or expired link reports itself closed rather than 404, so the checkout
      // page can say "this link is no longer active" instead of "not found", which a
      // payer reads as a broken link.
      const expired = link.expiresAt !== null && link.expiresAt.getTime() <= context.deps.now().getTime();
      const exhausted = link.maxUses !== null && link.useCount >= link.maxUses;
      const currency = link.currency as CurrencyCode;

      return {
        id: link.publicId,
        title: link.title,
        description: link.description,
        amount: link.amountMinor === null ? null : fromStoredMinor(link.amountMinor, currency).minor,
        currency: link.currency,
        merchantName: link.merchantName,
        active: link.isActive && !expired && !exhausted,
      };
    });

    if (!view) throw errors.notFound("Payment link");
    return ok({ link: view });
  },
};
