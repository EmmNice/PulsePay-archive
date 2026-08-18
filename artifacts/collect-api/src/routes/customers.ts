/**
 * Customer routes.
 *
 * Deliberately thin, and deliberately incurious. `COLLECT-CUSTOMER-SEMANTICS` records
 * that who "customer" refers to in this product is still unconfirmed, so these endpoints
 * store what the merchant tells us — an email, optionally a name and phone — and infer
 * nothing. No identity resolution, no linking to a consumer-app user, no assumption that
 * the email belongs to a natural person.
 */
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import * as schema from "../db/schema/index.js";
import { newPublicId } from "../db/ids.js";
import { errors } from "../http/errors.js";
import { type RequestContext, created, ok, requireActor } from "../http/pipeline.js";
import type { RouteDefinition } from "../http/router.js";

export const createCustomerSchema = z
  .object({
    email: z.string().trim().email().max(320),
    name: z.string().trim().max(200).optional(),
    phone: z.string().trim().max(40).optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

interface CustomerResource {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly phone: string | null;
  readonly createdAt: string;
}

function serialise(row: typeof schema.customers.$inferSelect): CustomerResource {
  return {
    id: row.publicId,
    email: row.email ?? "",
    name: row.name,
    phone: row.phone,
    createdAt: row.createdAt.toISOString(),
  };
}

export const createCustomerRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/customers",
  permission: "customers:write",
  // Idempotent on the merchant's key, and also on email within the tenant (below), so a
  // double-submit does not accumulate duplicate customer rows.
  idempotency: { scope: "customers.create" },
  async handler(context) {
    const { tenant } = requireActor(context);
    const input = context.body as z.infer<typeof createCustomerSchema>;
    const email = input.email.toLowerCase();

    const customer = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const existing = await tx
        .select()
        .from(schema.customers)
        .where(
          and(
            eq(schema.customers.businessId, tenant.businessId),
            eq(schema.customers.environment, tenant.environment),
            eq(schema.customers.email, email),
          ),
        )
        .limit(1);

      // Return the existing customer rather than erroring on a duplicate email. A
      // merchant re-sending a known payer is a normal thing, not a conflict, and a 409
      // here would push them towards inventing distinct emails.
      if (existing[0]) return existing[0];

      const inserted = await tx
        .insert(schema.customers)
        .values({
          publicId: newPublicId("customer"),
          businessId: tenant.businessId,
          environment: tenant.environment,
          email,
          name: input.name ?? null,
          phone: input.phone ?? null,
          meta: input.meta ?? {},
        })
        .returning();
      return inserted[0]!;
    });

    return created({ customer: serialise(customer) });
  },
};

export const getCustomerRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/customers/:customerId",
  permission: "customers:read",
  async handler(context) {
    const { tenant } = requireActor(context);
    const row = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .select()
        .from(schema.customers)
        .where(eq(schema.customers.publicId, context.params.customerId!))
        .limit(1);
      return rows[0] ?? null;
    });
    // 404, not 403, for another merchant's customer — row-level security returns nothing,
    // so we genuinely cannot tell "not yours" from "not there".
    if (!row) throw errors.notFound("Customer");
    return ok({ customer: serialise(row) });
  },
};

export const listCustomersRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/customers",
  permission: "customers:read",
  async handler(context) {
    const { tenant } = requireActor(context);
    const rawLimit = context.request.query.get("limit");
    const limit = rawLimit ? Math.min(Math.max(Number(rawLimit), 1), 100) : 25;

    const customers = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .select()
        .from(schema.customers)
        .orderBy(desc(schema.customers.id))
        .limit(limit);
      return rows.map(serialise);
    });
    return ok({ customers, hasMore: customers.length === limit });
  },
};
