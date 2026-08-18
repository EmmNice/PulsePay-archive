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
import { getBalanceRoute } from "./balance.js";
import { healthRoute, readinessRoute } from "./health.js";
import { providerWebhookRoute } from "./webhooks.js";
import {
  loginRoute,
  logoutRoute,
  meRoute,
  mfaConfirmRoute,
  mfaSetupRoute,
  mfaVerifyRoute,
} from "./auth.js";
import { checkoutRoute } from "./checkout.js";
import {
  createCustomerRoute,
  createCustomerSchema,
  getCustomerRoute,
  listCustomersRoute,
} from "./customers.js";
import {
  createPaymentLinkRoute,
  createPaymentLinkSchema,
  getPaymentLinkRoute,
  listPaymentLinksRoute,
  resolvePaymentLinkRoute,
} from "./paymentLinks.js";
import {
  createEndpointRoute,
  createEndpointSchema,
  deleteEndpointRoute,
  listEndpointsRoute,
  rotateEndpointSecretRoute,
} from "./webhookEndpoints.js";
import {
  createApiKeyRoute,
  createApiKeySchema,
  listApiKeysRoute,
  listDiscrepanciesRoute,
  revokeApiKeyRoute,
} from "./apiKeys.js";
import { listCurrenciesRoute } from "./config.js";
import { adminAuthRoutes } from "./adminAuth.js";
import { adminDashboardRoute } from "./admin/dashboard.js";
import {
  adminGetMerchantRoute,
  adminListMerchantsRoute,
  adminMerchantListQuerySchema,
} from "./admin/merchants.js";
import {
  adminListTransactionsRoute,
  adminTraceTransactionRoute,
  adminTransactionQuerySchema,
} from "./admin/transactions.js";
import {
  adminDiscrepancyQuerySchema,
  adminInboundWebhookQuerySchema,
  adminListDiscrepanciesRoute,
  adminListInboundWebhooksRoute,
  adminListOutboundWebhooksRoute,
  adminListReconciliationRunsRoute,
  adminListSettlementsRoute,
  adminListUnattributedRoute,
  adminOutboundWebhookQuerySchema,
  adminSettlementQuerySchema,
} from "./admin/operations.js";
import {
  activateMerchantSchema,
  adminActivateMerchantRoute,
  adminRestoreMerchantRoute,
  adminReviewVerificationRoute,
  adminSetRiskTierRoute,
  adminSuspendMerchantRoute,
  restoreMerchantSchema,
  riskTierSchema,
  suspendMerchantSchema,
  verificationReviewSchema,
} from "./admin/merchantActions.js";
import {
  adminResolveDiscrepancyRoute,
  adminResolveInflowRoute,
  adminRetryDeliveryRoute,
  resolveDiscrepancySchema,
  resolveInflowSchema,
  retryDeliverySchema,
} from "./admin/operationsActions.js";
import {
  adminSetCapabilityRoute,
  adminSetCurrencyRoute,
  capabilitySchema,
  currencyToggleSchema,
} from "./admin/configActions.js";
import {
  adminApiActivityRoute,
  adminAuditQuerySchema,
  adminListAuditRoute,
  adminListCapabilitiesRoute,
  adminListComplianceRoute,
  adminListCurrenciesRoute,
  adminListCustomersRoute,
  adminListFeeRulesRoute,
  adminListStaffRoute,
  adminProviderHealthRoute,
} from "./admin/platform.js";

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

    // -- Session authentication (public: the cookie is the credential) -----
    loginRoute,
    mfaVerifyRoute,
    mfaSetupRoute,
    mfaConfirmRoute,
    logoutRoute,
    meRoute,

    // -- Checkout (public: the payment id is the capability) ---------------
    checkoutRoute,
    resolvePaymentLinkRoute,

    // -- Payments ----------------------------------------------------------
    withSchemas(createPaymentRoute, { body: createPaymentSchema }),
    getPaymentRoute,
    withSchemas(listPaymentsRoute, { query: listQuerySchema }),

    // -- Transactions ------------------------------------------------------
    withSchemas(listTransactionsRoute, { query: listQuerySchema }),

    // -- Balance (derived from the ledger) ---------------------------------
    getBalanceRoute,

    // -- Configuration (currency availability, read-only) ------------------
    listCurrenciesRoute,

    // -- Customers ---------------------------------------------------------
    withSchemas(createCustomerRoute, { body: createCustomerSchema }),
    getCustomerRoute,
    withSchemas(listCustomersRoute, { query: listQuerySchema }),

    // -- Payment links -----------------------------------------------------
    withSchemas(createPaymentLinkRoute, { body: createPaymentLinkSchema }),
    getPaymentLinkRoute,
    withSchemas(listPaymentLinksRoute, { query: listQuerySchema }),

    // -- Outbound webhook endpoints ----------------------------------------
    withSchemas(createEndpointRoute, { body: createEndpointSchema }),
    listEndpointsRoute,
    rotateEndpointSecretRoute,
    deleteEndpointRoute,

    // -- Developer: API keys, and the merchant discrepancy queue -----------
    withSchemas(createApiKeyRoute, { body: createApiKeySchema }),
    listApiKeysRoute,
    revokeApiKeyRoute,
    listDiscrepanciesRoute,

    // -- Platform admin console --------------------------------------------
    //
    // A separate audience on a separate namespace. Every route below the auth
    // ones declares a `staffPermission`, which the router requires to be
    // mutually exclusive with `permission` — so an admin endpoint cannot be
    // reached by a merchant credential and a merchant endpoint cannot be reached
    // by a staff session.
    ...adminAuthRoutes,
    adminDashboardRoute,
    withSchemas(adminListMerchantsRoute, { query: adminMerchantListQuerySchema }),
    adminGetMerchantRoute,
    withSchemas(adminListTransactionsRoute, { query: adminTransactionQuerySchema }),
    adminTraceTransactionRoute,
    withSchemas(adminListInboundWebhooksRoute, { query: adminInboundWebhookQuerySchema }),
    withSchemas(adminListOutboundWebhooksRoute, { query: adminOutboundWebhookQuerySchema }),
    withSchemas(adminListSettlementsRoute, { query: adminSettlementQuerySchema }),
    adminListReconciliationRunsRoute,
    withSchemas(adminListDiscrepanciesRoute, { query: adminDiscrepancyQuerySchema }),
    adminListUnattributedRoute,
    adminListCurrenciesRoute,
    adminListCapabilitiesRoute,
    adminListFeeRulesRoute,
    adminProviderHealthRoute,
    adminApiActivityRoute,
    withSchemas(adminListAuditRoute, { query: adminAuditQuerySchema }),
    adminListComplianceRoute,
    adminListCustomersRoute,
    adminListStaffRoute,

    /*
     * Privileged admin WRITES.
     *
     * None declares an `idempotency` scope: that middleware stores its record under a
     * tenant and a staff request has none. Each is instead a guarded state transition,
     * so a repeat is a reported no-op rather than a second effect — a stronger property,
     * because it also holds for two operators acting at once.
     */
    withSchemas(adminSuspendMerchantRoute, { body: suspendMerchantSchema }),
    withSchemas(adminRestoreMerchantRoute, { body: restoreMerchantSchema }),
    withSchemas(adminActivateMerchantRoute, { body: activateMerchantSchema }),
    withSchemas(adminSetRiskTierRoute, { body: riskTierSchema }),
    withSchemas(adminReviewVerificationRoute, { body: verificationReviewSchema }),
    withSchemas(adminResolveDiscrepancyRoute, { body: resolveDiscrepancySchema }),
    withSchemas(adminResolveInflowRoute, { body: resolveInflowSchema }),
    withSchemas(adminRetryDeliveryRoute, { body: retryDeliverySchema }),
    withSchemas(adminSetCurrencyRoute, { body: currencyToggleSchema }),
    withSchemas(adminSetCapabilityRoute, { body: capabilitySchema }),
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
  // Session auth: the cookie is the credential, so these carry no RBAC permission.
  "POST /v1/auth/login",
  "POST /v1/auth/mfa",
  "POST /v1/auth/mfa/setup",
  "POST /v1/auth/mfa/confirm",
  "POST /v1/auth/logout",
  "GET /v1/me",
  // Checkout: the payer holds no credential; the opaque id is the capability.
  "GET /v1/checkout/:paymentId",
  "GET /v1/links/:linkId",
  /*
   * Staff auth. Public for the same reason as the merchant auth routes — a route
   * that checks a credential cannot require one to have been checked already —
   * and, like them, each verifies the session itself.
   *
   * "Public" here does not mean unprotected. All four credential-checking paths
   * are in `AUTH_LIMITED_PATHS` so they are rate-limited per IP, the MFA routes
   * refuse without a valid half-authenticated session, and none of them can
   * produce a session that holds a permission: only `POST /v1/admin/auth/mfa` and
   * `.../mfa/confirm` set `mfa_satisfied`, and both require a working TOTP code.
   */
  "POST /v1/admin/auth/login",
  "POST /v1/admin/auth/mfa",
  "POST /v1/admin/auth/mfa/setup",
  "POST /v1/admin/auth/mfa/confirm",
  "POST /v1/admin/auth/logout",
  "GET /v1/admin/me",
] as const;
