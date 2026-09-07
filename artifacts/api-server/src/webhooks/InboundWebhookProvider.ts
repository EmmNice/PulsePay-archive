/**
 * Provider-agnostic inbound webhook contract.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * Inbound money notifications differ wildly between providers:
 *   • 9PSB       — Basic Auth, event chosen by `?event=` query param, and TWO
 *                  payload shapes (SHORT and LONG) for the same event.
 *   • Flutterwave— `verif-hash` header, event in the JSON body.
 * ...but the money-safety pipeline around them is IDENTICAL every time:
 *
 *   authenticate → log receipt → dedupe → ack fast → re-confirm
 *   server-to-server → exact-amount check → credit exactly once under lock
 *
 * That pipeline is the risky part, so it is written ONCE in
 * `handleInboundWebhook` and never duplicated per provider. A provider only
 * supplies the three things that are genuinely provider-specific:
 *
 *   1. authenticate()  — how to prove the request is really from them
 *   2. parse()         — how to read their payload into a normalized event
 *   3. confirm()       — how to independently re-verify the event is real
 *   4. ack()           — the exact response body they require
 *
 * ── SWAPPING / ADDING A PROVIDER ─────────────────────────────────────────────
 * 1. Create a file implementing `InboundWebhookProvider`.
 * 2. Register it in `webhooks/registry.ts`.
 * Done. No route changes, no changes to the crediting logic, no schema changes.
 * The generic route `POST /api/webhooks/:provider` picks it up automatically,
 * and `INBOUND_CREDIT_PROVIDER` decides which one owns bank-transfer inflows.
 */

/** Everything a provider needs to inspect an incoming request. */
export interface InboundWebhookContext {
  /** Lower-cased header map. */
  headers: Record<string, string | string[] | undefined>;
  /** Parsed JSON body. */
  body: Record<string, any>;
  /** Raw body buffer — required for HMAC-style schemes. */
  rawBody?: Buffer | string;
  /** Query params (9PSB routes its event type through `?event=`). */
  query: Record<string, any>;
}

/**
 * A normalized inbound event. `kind` drives what the generic handler does:
 *   bank_credit     — money landed in a user's NUBAN → credit their wallet
 *   card_credit     — a card charge settled → credit their wallet
 *   account_upgrade — KYC tier change notification → update the user record
 *   ignored         — recognized but not money-affecting → ack and drop
 *   unrecognised    — UNKNOWN SHAPE THAT MENTIONS MONEY → refuse to ack
 */
export interface NormalizedInboundEvent {
  /**
   * `reversal` — the provider reversed an OUTBOUND payout we sent. This must
   * never credit a wallet directly: a failed transfer's money is returned only
   * through the admin-approved refund workflow, so auto-crediting here would
   * double-credit alongside that approval.
   *
   * `unrecognised` — a payload we cannot classify THAT CARRIES AN AMOUNT. This
   * is separate from `ignored` on purpose, and the distinction is worth money.
   *
   * `ignored` ends in a 200 with the provider's success shape, which tells them
   * the notification was delivered and understood. For a payload that mentions
   * no money that is correct and harmless. For one that does, it is the single
   * worst outcome available: the provider stops retrying, the money is never
   * credited, nothing is logged as wrong, and the only evidence is a customer
   * eventually asking where their deposit went.
   *
   * So an unclassifiable payload that mentions an amount must NOT be acked. It
   * is logged critical and answered with a retryable failure, which keeps the
   * provider redelivering while somebody works out what the shape is. Being
   * noisy and wrong is recoverable; being quiet and wrong is not.
   *
   * This exists because 9PSB's QR settlement payload is undocumented — we know
   * a shape we have never seen can arrive carrying real money.
   */
  /**
   * `meter_token` moves NO money and must never reach the crediting path.
   *
   * It is 9PSB's asynchronous delivery of a prepaid electricity token — a notification about a vend we
   * initiated and have already debited, not an inbound payment. It is in this union rather than being
   * handled by its own route so that it inherits the authentication, the receipt row, the
   * unique-index idempotency mutex and the provider's exact ack envelope; the handler dispatches it
   * before anything money-related and returns.
   */
  kind:
    | "bank_credit"
    | "card_credit"
    | "account_upgrade"
    | "reversal"
    | "meter_token"
    | "ignored"
    | "unrecognised";

  /**
   * The provider's own unique identifier for this notification. This is the
   * idempotency key — it MUST be stable across retries (9PSB retries up to 10x,
   * WaaS v3.1 §9).
   */
  providerRef: string;

  /** Our reference, when the provider echoes one back. */
  merchantRef?: string;

  /** Destination NUBAN / wallet account number (bank_credit). */
  accountNumber?: string;

  /**
   * Amount as a decimal STRING in major units (naira), never a float.
   * The generic handler converts to integer kobo for all comparisons.
   */
  amount?: string;

  currency?: string;

  /** Payment-source telemetry for reconciliation (Module 4 §4). */
  senderName?: string;
  senderAccountNumber?: string;
  senderBank?: string;
  narration?: string;

  /** account_upgrade only. */
  upgradeStatus?: string;
  upgradeMessage?: string;

  /** Merchant/business name the provider attributes the flow to (telemetry). */
  merchant?: string;

  /**
   * reversal only — the provider's reference for the ORIGINAL outbound payout,
   * used to locate the transfer being reversed.
   */
  reversalOriginalRef?: string;

  /**
   * meter_token only — the prepaid electricity token, and who it is for.
   *
   * `meterToken` is the value the customer types into their meter, so it is the one field in any
   * webhook payload that is directly worth money to whoever reads it. It is never logged in full.
   */
  meterToken?: string;
  /** The meter/account number 9PSB vended against, for the audit trail. */
  meterCustomerId?: string;
  /** The name on the meter, as the provider has it. Used only to corroborate, never to match. */
  meterCustomerName?: string;
  /** The biller (disco) 9PSB attributes the vend to. */
  meterBillerId?: string;

  /** Raw payload, persisted for audit. */
  raw: unknown;
}

/** Result of the mandatory server-to-server re-confirmation. */
export interface InboundConfirmation {
  /**
   * true ONLY when the provider independently confirms this credit is real and
   * settled. Anything else (false / throw) must never credit a wallet.
   */
  confirmed: boolean;
  /**
   * The provider-authoritative amount, if returned. When present the generic
   * handler credits THIS value, not the webhook's (zero-trust).
   */
  amount?: string;
  message?: string;
  /**
   * account_upgrade only — the status the provider's own status API reports.
   * Preferred over the webhook body's status, which is unverified input.
   */
  upgradeStatus?: string;
  /**
   * Who this credit belongs to, as established from the PROVIDER'S verified
   * response rather than the webhook body.
   *
   * Card funding has no NUBAN to attribute against, so the owning user is carried
   * in metadata we attached when creating the charge. That metadata was being read
   * out of the unverified webhook payload, which meant a caller holding the static
   * `verif-hash` value could point a genuinely-successful transaction at any user
   * id they liked and have the money credited there. Reading it from the
   * confirmation response closes that, because the provider is the one telling us
   * whose charge it was.
   */
  beneficiaryUserId?: string | null;
  /**
   * The provider's own record of OUR reference for this transaction, so the
   * handler can refuse a body that pairs one transaction's id with another's ref.
   */
  merchantRef?: string | null;
  raw?: unknown;
}

export interface InboundWebhookProvider {
  /** URL slug — becomes `POST /api/webhooks/<name>`. */
  readonly name: string;

  /** True when credentials/config for this provider are present. */
  readonly enabled: boolean;

  /**
   * Prove the request genuinely came from the provider.
   * MUST fail closed (return false) when its secret is unconfigured.
   */
  authenticate(ctx: InboundWebhookContext): boolean;

  /** Read the provider's payload into the normalized shape. */
  parse(ctx: InboundWebhookContext): NormalizedInboundEvent;

  /**
   * Independently re-verify the event server-to-server. A valid signature only
   * proves authenticity — never settlement — so this is what actually
   * authorizes money movement.
   *
   * Throwing means INDETERMINATE (provider unreachable): the handler will mark
   * the webhook failed for reconciliation and will NOT credit.
   */
  confirm(evt: NormalizedInboundEvent): Promise<InboundConfirmation>;

  /**
   * The exact ack body the provider requires. 9PSB, for example, treats
   * anything other than its documented shape as a failure and retries 5x.
   */
  ack(evt?: NormalizedInboundEvent): Record<string, unknown>;
}
