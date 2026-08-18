/**
 * The developer API reference.
 *
 * Documentation as DATA, not prose that drifts. Each entry describes one endpoint the
 * Collection API actually implements, and the reference page renders from this. A test
 * asserts the manifest's shape and that its money-carrying endpoints state the minor-unit
 * contract, so the documentation cannot quietly disagree with itself.
 *
 * This is a curated manifest rather than an auto-dump: it documents the STABLE, public
 * merchant surface, and each entry says the one thing an integrator gets wrong if it is
 * not said — that amounts are minor units, that `amountToTransfer` is not the face amount,
 * that a webhook must be verified.
 */
export interface ApiEndpointDoc {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly summary: string;
  /** The scope an API key needs, or "session" for dashboard-only, or "public". */
  readonly auth: string;
  readonly notes?: readonly string[];
}

export interface ApiSection {
  readonly title: string;
  readonly endpoints: readonly ApiEndpointDoc[];
}

export const API_REFERENCE: readonly ApiSection[] = [
  {
    title: "Payments",
    endpoints: [
      {
        method: "POST",
        path: "/v1/payments",
        summary: "Create a payment and its collection instrument.",
        auth: "payments:write",
        notes: [
          "amount is in integer minor units — 500000 is NGN 5,000.00. Never send a decimal.",
          "Requires an X-Idempotency-Key. Reuse it only when retrying the same request.",
          "The response's nextAction.amountToTransfer is what the payer must send, which " +
            "for a dynamic virtual account is fee-inclusive and NOT equal to amount.",
        ],
      },
      { method: "GET", path: "/v1/payments/:id", summary: "Read a payment.", auth: "payments:read" },
      { method: "GET", path: "/v1/payments", summary: "List payments.", auth: "payments:read" },
      {
        method: "GET",
        path: "/v1/transactions",
        summary: "List the authoritative financial records.",
        auth: "payments:read",
        notes: ["status (the payment outcome) and settlementStatus are separate dimensions."],
      },
      {
        method: "GET",
        path: "/v1/balance",
        summary: "The available balance, derived from the ledger.",
        auth: "settlements:read",
      },
    ],
  },
  {
    title: "Customers & payment links",
    endpoints: [
      { method: "POST", path: "/v1/customers", summary: "Create or return a customer by email.", auth: "customers:write" },
      { method: "GET", path: "/v1/customers", summary: "List customers.", auth: "customers:read" },
      { method: "POST", path: "/v1/payment_links", summary: "Create a shareable payment link.", auth: "payment_links:write" },
      { method: "GET", path: "/v1/payment_links", summary: "List payment links.", auth: "payment_links:read" },
    ],
  },
  {
    title: "Webhooks",
    endpoints: [
      {
        method: "POST",
        path: "/v1/webhook_endpoints",
        summary: "Register an endpoint to receive events.",
        auth: "webhooks:write",
        notes: [
          "The signing secret is returned ONCE. Store it now; it cannot be retrieved later.",
          "Verify every delivery: HMAC-SHA256 over `${timestamp}.${rawBody}` with your secret, " +
            "compared to the x-pulsepay-signature header, and reject a stale timestamp.",
        ],
      },
      { method: "GET", path: "/v1/webhook_endpoints", summary: "List your endpoints.", auth: "webhooks:read" },
      { method: "POST", path: "/v1/webhook_endpoints/:id/rotate_secret", summary: "Rotate the signing secret.", auth: "webhooks:write" },
      { method: "DELETE", path: "/v1/webhook_endpoints/:id", summary: "Deactivate an endpoint.", auth: "webhooks:write" },
    ],
  },
  {
    title: "API keys (dashboard only)",
    endpoints: [
      {
        method: "POST",
        path: "/v1/api_keys",
        summary: "Create a secret API key.",
        auth: "session (api_keys:write)",
        notes: [
          "Only a signed-in user can manage keys — an API key can never mint another key.",
          "The secret is shown once. A key's scopes are a subset of the API-key-permissible set.",
        ],
      },
      { method: "GET", path: "/v1/api_keys", summary: "List keys (last four characters only).", auth: "session (api_keys:read)" },
      { method: "DELETE", path: "/v1/api_keys/:id", summary: "Revoke a key immediately.", auth: "session (api_keys:write)" },
    ],
  },
  {
    title: "Checkout (public)",
    endpoints: [
      {
        method: "GET",
        path: "/v1/checkout/:paymentId",
        summary: "The payer-facing view of a payment.",
        auth: "public",
        notes: ["Display transfer.amountToTransfer, not amount — the payer must send the fee-inclusive figure."],
      },
    ],
  },
];

/** Every documented endpoint, flattened — for a search box or a completeness check. */
export function allEndpoints(): readonly ApiEndpointDoc[] {
  return API_REFERENCE.flatMap((section) => section.endpoints);
}
