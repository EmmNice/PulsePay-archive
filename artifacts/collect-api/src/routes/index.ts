/**
 * The route table.
 *
 * One place, so "what does this API expose and who may reach it" is a single list
 * rather than an archaeology exercise across route files. Every entry names its
 * permission; an entry with `permission: null` must state a `publicReason`, and the
 * `Router` refuses to register one that does not.
 *
 * `/v1` from day one. The consumer API has no version prefix (0 of 366 routes), so
 * this is a new convention rather than an extension of an existing one — necessary
 * because merchant integrations cannot be broken later.
 */
import { z } from "zod";
import { createPaymentSchema } from "../payments/collection.js";
import type { RequestContext } from "../http/pipeline.js";
import { type RouteDefinition, Router } from "../http/router.js";
import { withSchemas } from "../http/middleware/validate.js";
import {
  createPaymentRoute,
  getPaymentRoute,
  listPaymentsRoute,
} from "./payments.js";
import { listTransactionsRoute } from "./transactions.js";
import { healthRoute, readinessRoute } from "./health.js";
import { providerWebhookRoute } from "./webhooks.js";

const listQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    status: z.string().max(32).optional(),
  })
  .strict();

export function buildRouter(): Router<RequestContext> {
  const routes: RouteDefinition<RequestContext>[] = [
    // -- Diagnostics -------------------------------------------------------
    healthRoute,
    readinessRoute,

    // -- Provider ingress --------------------------------------------------
    providerWebhookRoute,

    // -- Payments ----------------------------------------------------------
    withSchemas(createPaymentRoute, { body: createPaymentSchema }),
    getPaymentRoute,
    withSchemas(listPaymentsRoute, { query: listQuerySchema }),

    // -- Transactions ------------------------------------------------------
    withSchemas(listTransactionsRoute, { query: listQuerySchema }),
  ];

  return new Router<RequestContext>(routes);
}

/**
 * The routes reachable without a credential, as data.
 *
 * `security-invariants.test.ts` asserts this exact list. Adding a public route means
 * changing a security test on purpose, which is the point — "it needs to be public"
 * is a claim that should be argued once and then recorded, not decided in a route file
 * at 5pm.
 */
export const EXPECTED_PUBLIC_ROUTES = [
  "GET /v1/health",
  "GET /v1/ready",
  "POST /v1/webhooks/provider",
] as const;
