/**
 * Flutterwave v3 endpoint inventory, with provenance.
 *
 * EVERY PATH HERE WAS READ FROM OFFICIAL DOCUMENTATION. Nothing is inferred from a
 * naming pattern, and nothing is copied from a blog post or an unofficial SDK
 * except where noted as corroboration.
 *
 * The reason for recording provenance rather than just the string: a guessed path
 * fails at runtime, in production, on a money-moving call, with a 404 that looks
 * like a provider outage. It is far cheaper to be explicit now about which paths we
 * have evidence for and which we do not.
 *
 * WHY v3 AND NOT v4
 *
 *   Prompt §7: the multi-merchant subaccount structure our platform model needs is
 *   documented on v3. v4's charge flow documents no subaccount or split parameter.
 *   The version is confined to this directory so adopting v4 later — for
 *   capabilities where it is better — is an adapter change.
 *
 * WHAT v3 COSTS US, and is compensated for elsewhere:
 *
 *   · No separate sandbox host. Both environments are the same base URL and the key
 *     is the only distinction, so `assertKeyMatchesEnvironment` refuses a mismatch
 *     at construction.
 *   · No native idempotency header. PulsePay owns idempotency completely: a
 *     deterministic reference plus verify-before-retry.
 *   · No native test-scenario header. Sandbox behaviour is exercised with the
 *     provider's own documented facilities only.
 */

/**
 * Confidence in a path.
 *
 * `documented`  — read from an official reference or guide page.
 * `corroborated`— official page title confirms the operation exists in v3 and the
 *                 path is attested elsewhere, but we did not read it in the page
 *                 body. Must be exercised against sandbox before it carries money.
 */
export type Provenance = "documented" | "corroborated";

export interface EndpointSpec {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly provenance: Provenance;
  readonly source: string;
}

const spec = (
  method: EndpointSpec["method"],
  path: string,
  provenance: Provenance,
  source: string,
): EndpointSpec => ({ method, path, provenance, source });

/**
 * Virtual accounts — how a payer sends money.
 *
 * A dynamic account is created per payment, expires, and needs no identity
 * document. A static account is permanent and REQUIRES a BVN or NIN, which is a
 * natural person's identifier — a business does not have one. That is why static
 * accounts sit behind `FLW-VA-STATIC-IDENTITY` and dynamic is the default.
 */
export const VIRTUAL_ACCOUNTS = {
  create: spec(
    "POST",
    "/v3/virtual-account-numbers",
    "documented",
    "developer.flutterwave.com/v3.0/docs/ngn-virtual-accounts",
  ),
  createBulk: spec(
    "POST",
    "/v3/bulk-virtual-account-numbers",
    "documented",
    "developer.flutterwave.com/v3.0/docs/ngn-virtual-accounts",
  ),
  getBulkBatch: spec(
    "GET",
    "/v3/bulk-virtual-account-numbers/{batchId}",
    "documented",
    "developer.flutterwave.com/v3.0/docs/ngn-virtual-accounts",
  ),
} as const;

/**
 * Transactions — the authority for what actually happened.
 *
 * `verify` is what the five verification gates depend on. Everything else about a
 * payment is a prompt to call it.
 */
export const TRANSACTIONS = {
  verifyById: spec(
    "GET",
    "/v3/transactions/{id}/verify",
    "documented",
    "developer.flutterwave.com/v3.0/reference/verify-transaction",
  ),
  verifyByReference: spec(
    "GET",
    "/v3/transactions/verify_by_reference",
    "documented",
    "developer.flutterwave.com/v3.0/reference/verify-transaction-with-tx_ref",
  ),
  /** Reconciliation depends on this: the only check not requiring a webhook. */
  list: spec(
    "GET",
    "/v3/transactions",
    "documented",
    "developer.flutterwave.com/v3.0/reference/get-all-transactions",
  ),
  refund: spec(
    "POST",
    "/v3/transactions/{id}/refund",
    "documented",
    "flutterwavedoc.readme.io/v3.0/reference/transaction-refund",
  ),
} as const;

/** Settlement — read-only. Live transactions only; see FLW-SETTLEMENT-APPROVAL. */
export const SETTLEMENTS = {
  list: spec(
    "GET",
    "/v3/settlements",
    "documented",
    "developer.flutterwave.com/v3.0.0/reference/get-all-settlements",
  ),
  get: spec(
    "GET",
    "/v3/settlements/{id}",
    "documented",
    "developer.flutterwave.com/v3.0.0/reference/get-a-settlement",
  ),
} as const;

/**
 * Transfers — how a merchant is paid.
 *
 * `debit_subaccount` selects which balance funds the transfer, which is the field
 * the payout-subaccount structure depends on. Requires IP whitelisting
 * (`FLW-EGRESS-IP`), which is why payout egress sits behind its own transport.
 */
export const TRANSFERS = {
  create: spec(
    "POST",
    "/v3/transfers",
    "documented",
    "developer.flutterwave.com/v3.0/docs/payout-subaccount (withdrawal example)",
  ),
  get: spec(
    "GET",
    "/v3/transfers/{id}",
    "documented",
    "flutterwavedoc.readme.io/v3.0/reference/get-a-transfer",
  ),
  list: spec(
    "GET",
    "/v3/transfers",
    "documented",
    "flutterwavedoc.readme.io/v3.0/reference/get-all-transfers",
  ),
} as const;

/**
 * Collection subaccounts — the split-payment structure.
 *
 * Flutterwave splits each charge and settles the merchant's share to the
 * merchant's own bank account. PulsePay never holds merchant funds under this
 * model.
 */
export const COLLECTION_SUBACCOUNTS = {
  create: spec(
    "POST",
    "/v3/subaccounts",
    "documented",
    "developer.flutterwave.com/v3.0/docs/split-payments",
  ),
} as const;

/**
 * Payout subaccounts — the "Flutterwave MFB wallet" structure.
 *
 * Each merchant gets an NGN wallet whose creation response reports
 * `bank_name: "Flutterwave MFB"`, which is where that phrase in the requirements
 * comes from. NGN ONLY at the provider, so this structure cannot carry USD, EUR or
 * GBP — recorded as a capability limit rather than discovered later.
 */
export const PAYOUT_SUBACCOUNTS = {
  create: spec(
    "POST",
    "/v3/payout-subaccounts",
    "documented",
    "developer.flutterwave.com/v3.0/docs/payout-subaccount",
  ),
  list: spec(
    "GET",
    "/v3/payout-subaccounts",
    "documented",
    "developer.flutterwave.com/v3.0/docs/payout-subaccount",
  ),
  balances: spec(
    "GET",
    "/v3/payout-subaccounts/{accountReference}/balances",
    "documented",
    "developer.flutterwave.com/v3.0/docs/payout-subaccount",
  ),
  transactions: spec(
    "GET",
    "/v3/payout-subaccounts/{accountReference}/transactions",
    "documented",
    "developer.flutterwave.com/v3.0/docs/payout-subaccount",
  ),
  /**
   * TEST MODE ONLY. Simulates a wallet credit.
   *
   * This is the provider's own documented test facility, so using it is not
   * fabricating a payment — it is the sanctioned way to exercise the inflow path
   * without real money. The adapter refuses to call it outside sandbox.
   */
  simulateFunding: spec(
    "POST",
    "/v3/payout-subaccounts/{accountReference}/fund-account",
    "documented",
    "developer.flutterwave.com/v3.0/docs/payout-subaccount (Mocking Wallet Funding)",
  ),
  delete: spec(
    "DELETE",
    "/v3/payout-subaccounts/{accountReference}",
    "documented",
    "developer.flutterwave.com/v3.0/docs/payout-subaccount",
  ),
} as const;

/** Banks — needed to validate a payout destination before money is sent to it. */
export const BANKS = {
  list: spec(
    "GET",
    "/v3/banks/{country}",
    "documented",
    "developer.flutterwave.com/v3.0/reference/get-all-banks",
  ),
  /**
   * Confirm an account name before paying into it.
   *
   * `corroborated` rather than `documented`: the v3 reference page "Retrieve Bank
   * Account Name" confirms the operation, and this path is attested, but the path
   * was not read from the page body. It must be exercised against sandbox before it
   * is relied on — and it is not on the critical path, since it only gates
   * enabling a payout destination.
   */
  resolveAccount: spec(
    "POST",
    "/v3/accounts/resolve",
    "corroborated",
    "developer.flutterwave.com/v3.0/reference/resolve-account-transfer-details",
  ),
} as const;

/**
 * Deliberately absent.
 *
 * Recorded so a later reader knows these were considered and rejected rather than
 * overlooked. Implementing any of them requires either provider confirmation or a
 * decision that is not ours to make.
 */
export const NOT_IMPLEMENTED = {
  /** Collect uses bank transfer. Card acceptance needs FLW-METHODS confirmation. */
  cardCharge: "Not needed for the NGN bank-transfer flow; requires FLW-METHODS.",
  ussdCharge: "Requires FLW-METHODS confirmation that USSD is enabled.",
  mobileMoneyCharge: "Requires FLW-METHODS confirmation; not applicable to NGN.",
  /** v4 has a distinct auth model and host; adopting it is a separate decision. */
  v4Anything: "v4 requires OAuth2 and a different host. See ARCHITECTURE §10.2.",
} as const;

/** Substitute `{placeholder}` segments. Values are URL-encoded. */
export function buildPath(
  endpoint: EndpointSpec,
  params: Readonly<Record<string, string | number>> = {},
): string {
  return endpoint.path.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) {
      throw new Error(`Endpoint ${endpoint.path} requires a "${key}" parameter.`);
    }
    return encodeURIComponent(String(value));
  });
}

/** Every endpoint, for the provenance test. */
export const ALL_ENDPOINTS: readonly EndpointSpec[] = [
  ...Object.values(VIRTUAL_ACCOUNTS),
  ...Object.values(TRANSACTIONS),
  ...Object.values(SETTLEMENTS),
  ...Object.values(TRANSFERS),
  ...Object.values(COLLECTION_SUBACCOUNTS),
  ...Object.values(PAYOUT_SUBACCOUNTS),
  ...Object.values(BANKS),
];
