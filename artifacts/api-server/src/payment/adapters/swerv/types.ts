/**
 * Swerv (Swervpay) wire types — transcribed from the published OpenAPI document.
 *
 * Source: https://docs.swervpay.co/api-reference/openapi.json
 *   title "Swervpay Developer API Specification"
 *   servers: https://api.swervpay.co/api/v1 (production)
 *            https://sandbox.swervpay.co/api/v1 (sandbox)
 *
 * ## Why these are transcribed rather than guessed
 *
 * `docs/card-issuer-integration-gap.md` records what happened the last time a card
 * issuer was integrated against assumed request shapes: every field of
 * `POST /customers` was rejected as unknown, and no card was ever created. The
 * schema names below (`TypesCreateCardInput`, `TypesBusinessVirtualCard`, …) are
 * the provider's own component names, kept so anybody can diff this file against
 * the spec without translating.
 *
 * ## Nothing here is optimistic
 *
 * Every field the spec declares without `required` is optional here, including
 * ones it would be convenient to rely on. In particular `TypesBusinessToken.
 * expires_at` is `integer | nullable` in the spec, so it is `number | null` here
 * and the client must cope with not being told when its token dies.
 */

// ── Authentication ───────────────────────────────────────────────────────────

/** `TypesBusinessToken` */
export interface SwervTokenMeta {
  /** Unix seconds. Nullable in the spec — see SwervClient for how that is handled. */
  expires_at?: number | null;
  /** Unix seconds. */
  issued_at?: number;
  type?: string;
}

/** `TypesBusinessTokenResponse` — the body of `POST /auth`. */
export interface SwervTokenResponse {
  access_token?: string;
  token?: SwervTokenMeta;
}

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * `UsererrorError` — the only error shape the spec documents, returned for 401,
 * 403 and 500 alike. There is no documented error `code` field and no
 * field-level validation structure, so `values` is the only place detail can
 * appear.
 */
export interface SwervErrorBody {
  message?: string;
  values?: Record<string, unknown>;
}

// ── Cards ────────────────────────────────────────────────────────────────────

/**
 * Card issuer (scheme) as Swerv names it. The spec types this as a bare string;
 * the supported values come from the Create Card page's currency/issuer/type
 * matrix.
 */
export type SwervCardIssuer = "VISA" | "MASTERCARD" | "VERVE";

/** Card product tier. Same provenance as `SwervCardIssuer`. */
export type SwervCardType = "DEFAULT" | "LITE" | "COOPERATE";

/** `TypesCreateCardDocumentInput` — required for LITE cards. */
export interface SwervCreateCardDocument {
  document_number?: string;
  document_type?: string;
}

/**
 * `TypesCreateCardInput` — body of `POST /cards`.
 *
 * The spec marks nothing as required at the schema level, but the Create Card
 * page states that `currency`, `issuer` and `type` are required, and that the
 * currency/issuer/type combination must be one of:
 *
 *   USD + VISA        → DEFAULT | LITE | COOPERATE
 *   USD + MASTERCARD  → LITE only
 *   NGN + VERVE       → DEFAULT
 *
 * `amount` is documented on that page as the currency's MAJOR unit ("1000 means
 * NGN 1,000, not 1,000 kobo") — which contradicts the fund/withdraw wording. See
 * `./amounts.ts`, which is the single place that decision is encoded.
 */
export interface SwervCreateCardInput {
  amount?: number;
  business_email?: string;
  currency: string;
  customer_id: string;
  director_bvn?: string;
  document?: SwervCreateCardDocument;
  /** `YYYY-MM-DD`. */
  expiry_date?: string;
  issuer: SwervCardIssuer;
  name_on_card?: string;
  phone_number?: string;
  rc_number?: string;
  type: SwervCardType;
}

/**
 * `ResponseCardCreationResponse` — the body of `POST /cards`.
 *
 * This is the entire response: an id and a message. No PAN, no CVV, no expiry,
 * no balance, no status. Card details require a follow-up `GET /cards/{id}`, and
 * the Set Card PIN page states that issuance is confirmed by the `card.created`
 * webhook — so a card is not necessarily usable the instant this returns.
 */
export interface SwervCardCreationResponse {
  card_id?: string;
  message?: string;
}

/**
 * `TypesBusinessVirtualCard` — `GET /cards/{id}` and each element of
 * `GET /cards`.
 *
 * Two things about this shape drive the adapter's mapping:
 *
 * 1. `freeze` is a separate boolean from `status`. A frozen card is (per the
 *    webhook samples) still `status: "ACTIVE"` with `freeze: true`, so reading
 *    `status` alone reports a frozen card as spendable. `./status.ts` gives the
 *    boolean precedence for that reason.
 * 2. Both `card_number`/`cvv` and `encrypted_details` are declared. The Card
 *    overview page documents the AES envelope, so `encrypted_details` is treated
 *    as the source of truth and the plaintext fields as a fallback that may be
 *    absent. See `./cardDetails.ts`.
 */
export interface SwervVirtualCard {
  address_city?: string;
  address_country?: string;
  address_postal_code?: string;
  address_state?: string;
  address_street?: string;
  balance?: number;
  /** Plaintext PAN. May be absent; prefer `encrypted_details`. */
  card_number?: string;
  created_at?: string;
  currency?: string;
  /** Plaintext CVV. May be absent; prefer `encrypted_details`. */
  cvv?: string;
  /** AES-128-CBC ciphertext of the card details. See ./cardDetails.ts. */
  encrypted_details?: string;
  /** Free-form in the spec; observed as `MM/YY` and `YYYY-MM-DD` shapes. */
  expiry?: string;
  /** Frozen flag — independent of `status`. */
  freeze?: boolean;
  id?: string;
  is_physical?: boolean;
  /** Scheme: VISA | MASTERCARD | VERVE. */
  issuer?: string;
  masked_pan?: string;
  name_on_card?: string;
  pending_balance?: number;
  /** Lifecycle status. The spec does not enumerate the values; "ACTIVE" is the
   *  only one that appears in any documented sample. */
  status?: string;
  total_funded?: number;
  /** Product tier: DEFAULT | LITE | COOPERATE. */
  type?: string;
  updated_at?: string;
}

/**
 * `TypesBusinessVirtualCardTransaction` — `GET /cards/{id}/transactions` and
 * `GET /cards/{id}/transactions/{transactionId}`.
 */
export interface SwervCardTransaction {
  amount?: number;
  /** FUNDING | WITHDRAW | Transaction (the webhook docs' exact casing). */
  category?: string;
  /** Provider-side fee on this transaction. */
  charges?: number;
  created_at?: string;
  currency?: string;
  description?: string;
  id?: string;
  merchant_city?: string;
  merchant_country?: string;
  merchant_mcc?: string;
  merchant_mid?: string;
  merchant_name?: string;
  merchant_postal_code?: string;
  merchant_state?: string;
  reference?: string;
  report?: boolean;
  report_message?: string;
  /** APPROVED | DECLINED | COMPLETED | FAILED | REVERSE. */
  status?: string;
  /** DEBIT | CREDIT. */
  type?: string;
  updated_at?: string;
}

/** `OpenapiFundCardRequest` — body of both `POST /cards/{id}/fund` and `/withdraw`. */
export interface SwervCardAmountRequest {
  amount: number;
}

/** `OpenapiSetCardPinRequest` — body of `PATCH /cards/{id}/pin`. */
export interface SwervSetCardPinRequest {
  /** Exactly four digits, per the Set Card PIN page. */
  pin: string;
}

/** `ResponseSuccessResponse` — freeze, unfreeze, terminate, pin, blacklist, kyc. */
export interface SwervSuccessResponse {
  message?: string;
}

/**
 * `TypesBusinessTransaction` — the transaction object echoed by fund/withdraw
 * inside `OpenapiResponseData`. Only the fields the card path can use are listed
 * as significant; the rest are carried for completeness.
 */
export interface SwervBusinessTransaction {
  amount?: number;
  category?: string;
  charges?: number;
  created_at?: string;
  detail?: string;
  fiat_rate?: number;
  id?: string;
  payment_method?: string;
  reference?: string;
  report?: boolean;
  report_message?: string;
  session_id?: string;
  status?: string;
  type?: string;
  updated_at?: string;
}

/** `OpenapiResponseData` — body of `POST /cards/{id}/fund` and `/withdraw`. */
export interface SwervTransactionEnvelope {
  message?: string;
  transaction?: SwervBusinessTransaction;
}

// ── Customers ────────────────────────────────────────────────────────────────

/**
 * `CustomerCreateInput` — body of `POST /customers`.
 *
 * Note what is NOT here: no BVN, no date of birth, no phone number. Identity
 * data is submitted separately through `POST /customers/{id}/kyc`, which is why
 * the adapter's `createCustomer` is a two-call sequence.
 */
export interface SwervCustomerCreateInput {
  country?: string;
  email?: string;
  firstname?: string;
  lastname?: string;
  middlename?: string;
}

/** `TypesBusinessCustomer` — `POST /customers`, `GET /customers/{id}`, `GET /customers`. */
export interface SwervCustomer {
  country?: string;
  created_at?: string;
  email?: string;
  first_name?: string;
  id?: string;
  is_blacklisted?: boolean;
  last_name?: string;
  middle_name?: string;
  phone_number?: string;
  /** Not enumerated in the spec. */
  status?: string;
  /** KYC tier the customer has reached. Not enumerated in the spec. */
  tier?: string;
  updated_at?: string;
}

/** `TypesTier1KycInput` — the `information` half of the KYC request. */
export interface SwervTier1Kyc {
  address?: string;
  bvn?: string;
  city?: string;
  country?: string;
  /** `YYYY-MM-DD`. */
  date_of_birth?: string;
  phone_number?: string;
  postal_code?: string;
  /** Ghana equivalent of BVN; unused for Nigerian customers. */
  ssnit?: string;
  state?: string;
}

/** `TypesTier2KycInput` — the `document` half of the KYC request. */
export interface SwervTier2Kyc {
  /** Document image URL. */
  document?: string;
  document_number?: string;
  document_type?: string;
  /** Passport photograph URL. */
  passport?: string;
}

/** `OpenapiCustomerKycRequest` — body of `POST /customers/{id}/kyc`. */
export interface SwervCustomerKycRequest {
  document?: SwervTier2Kyc;
  information?: SwervTier1Kyc;
  /** Tier being submitted. The spec types this as a bare string. */
  tier?: string;
}

/** `OpenapiUpdatecustomerRequest` — body of `POST /customers/{id}/update`. */
export interface SwervCustomerUpdateRequest {
  email?: string;
  phone_number?: string;
}

// ── Webhooks ─────────────────────────────────────────────────────────────────

/**
 * Card webhook event names, exactly as Swerv spells them.
 *
 * `card.freezed` and `card.unfreezed` are the provider's spellings and are kept
 * verbatim — correcting them here would mean never matching a real delivery.
 */
export const SWERV_CARD_EVENTS = [
  "card.created",
  "card.terminated",
  "card.freezed",
  "card.unfreezed",
  /** Fired when a card is FUNDED, despite the name. */
  "card.updated",
  "card.transaction",
  "card.charges",
  "card.contactless.activation",
  /*
   * ── Two events the docs list and this union did not ───────────────────────
   *
   * Both appear in Swerv's own event list on the card webhooks page and neither was here, so both
   * fell to the handler's `default:` branch and were acknowledged with "no handler" — which looks
   * like a deliberate choice in the log and is not one.
   *
   * `card.created.failed` is the consequential one. Issuance failing is not a no-op: without it a
   * card sits in whatever pending state creation left it in, for ever, while the customer waits for
   * something that is never coming.
   *
   * `card.authorization` fires at authorisation time, before `card.transaction` settles. It is
   * deliberately NOT acted on for money — settlement is the event that moves the ledger — but it is
   * named here so that "we ignore this on purpose" is a statement in the code rather than an
   * accident of an incomplete list.
   */
  "card.created.failed",
  "card.authorization",
] as const;

export type SwervCardEvent = (typeof SWERV_CARD_EVENTS)[number];

/** Transaction `category` values from the card webhook page. */
export type SwervTransactionCategory = "FUNDING" | "WITHDRAW" | "Transaction";

/** Transaction `type` values. */
export type SwervTransactionType = "DEBIT" | "CREDIT";

/**
 * Transaction `status` values.
 *
 * `REVERSE` (not "REVERSED") is the provider's spelling.
 */
export type SwervTransactionStatus =
  | "APPROVED"
  | "DECLINED"
  | "COMPLETED"
  | "FAILED"
  | "REVERSE";

/** `charge_type` values on `card.charges`. */
export type SwervChargeType = "CARD_DECLINE_FEE" | "CROSS_BORDER_FEE";

/** Common envelope: every documented event is `{ event, data }`. */
export interface SwervWebhookEnvelope<TData = Record<string, unknown>> {
  event?: string;
  /**
   * Present only on `card.contactless.activation`. Standard events carry no
   * event identifier at all — see `./webhookEvents.ts` for what that forces.
   */
  id?: string;
  data?: TData;
}

/** `data` for card.created / card.terminated / card.freezed / card.unfreezed. */
export interface SwervCardStateEventData {
  id?: string;
  business_id?: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
}

/** `data` for card.updated (fired on funding), which adds a balance. */
export interface SwervCardUpdatedEventData extends SwervCardStateEventData {
  balance?: number;
}

/** `data` for card.transaction. */
export interface SwervCardTransactionEventData {
  /**
   * Per the documented sample this repeats the card id, which is why
   * `transaction_id` below — not this — is the transaction's identifier.
   */
  id?: string;
  /**
   * The transaction's own unique identifier.
   *
   * Swerv confirmed (2026-08-31) that this is the unique transaction id and that the
   * idempotency key should be `event + transaction_id + status`. It is absent from the
   * published sample payload, which is what made the `id`/`card_id` duplication look like
   * the transaction id was missing entirely.
   */
  transaction_id?: string;
  card_id?: string;
  business_id?: string;
  /** Retained for reconciliation. NOT the idempotency key — `transaction_id` is. */
  reference?: string;
  amount?: number;
  charges?: number;
  status?: string;
  type?: string;
  merchant_name?: string;
  merchant_city?: string;
  merchant_country?: string;
  merchant_postal_code?: string;
  merchant_state?: string;
  merchant_mcc?: string;
  merchant_mid?: string;
  currency?: string;
  category?: string;
  /**
   * The card's balance AFTER this transaction, as the issuer computed it.
   *
   * Undeclared until 2026-09-09 and therefore unread, which was the whole of the
   * balance-drift defect: the handler applied `balance + amount` while the very same
   * payload carried the authoritative post-transaction figure. `card.updated` then set
   * that same figure absolutely, so a funding was counted twice and the customer's
   * card read $1.41 high — see the docblock on the balance write in swervWebhook.ts.
   *
   * OBSERVED on three consecutive live events for card_19LrkAY4mmCYwPAJ6qzz
   * (2026-09-09 18:00–18:04 UTC), each agreeing exactly with the `card.updated`
   * balance delivered alongside it:
   *
   *   CREDIT 1.41 FUNDING  → card_balance 3.9299999999999997
   *   CREDIT 1.41 FUNDING  → card_balance 5.34
   *   DEBIT  0.995 WITHDRAW → card_balance 4.34
   *
   * Optional because it is not in Swerv's published sample payload, so a delivery
   * without it must still be handled rather than assumed impossible.
   */
  card_balance?: number;
  created_at?: string;
  updated_at?: string;
}

/** `data` for card.charges. */
export interface SwervCardChargeEventData {
  id?: string;
  /**
   * NOT a link back to the declined card transaction. Do not use it as one.
   *
   * Swerv confirmed on 2026-08-31 that `card.charges` carries **no** identifier for the
   * transaction that caused the charge: `card.transaction.transaction_id` identifies a card
   * transaction, while this event's identifiers describe the separate fee transaction
   * debited from PulsePay's business wallet. Their exact position is that card id, merchant
   * details and timestamps "can assist with reconciliation, but should not be treated as a
   * definitive causal match".
   *
   * This field previously fed a promotion lookup against `card_failures`, on the assumption
   * that it might be the card transaction's id. That was wrong in the dangerous direction:
   * it would either never match, or coincidentally match an unrelated failure and charge a
   * customer for a decline that was not theirs.
   */
  transaction_id?: string;
  card_id?: string;
  business_id?: string;
  /** The FEE transaction's own reference. See the note on `transaction_id` above. */
  reference?: string;
  /**
   * The originating transaction, once Swerv exposes it.
   *
   * Swerv have said they "intend to expose the originating transaction ID/reference" as a
   * payload improvement. These names are declared ahead of that so the code can start using
   * a real causal link the day it appears, without another release — and so that reaching
   * for a link is an explicit, correctly-named act rather than a reinterpretation of a field
   * that means something else.
   *
   * All optional and all read defensively. Nothing depends on them existing.
   */
  source_transaction_id?: string;
  origin_transaction_id?: string;
  originating_transaction_id?: string;
  source_reference?: string;
  amount?: number;
  currency?: string;
  charge_type?: string;
  /** `BUSINESS_WALLET` for this event. */
  funding_source?: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
  /**
   * The card, NESTED — and this is where the card id actually lives.
   *
   * Swerv's published `card.charges` sample carries no top-level `card_id` at all. The flat field
   * above was declared on the assumption that it would, and `handleCardCharge` read
   * `data.card_id ?? data.id` — so on a real payload it resolved `data.id`, which is the FEE
   * transaction's id (`txn_…`), looked for a card by that, found none, and returned
   * `{ status: "ignored" }`.
   *
   * Every decline fee and cross-border fee Swerv charged us was therefore dropped, while the log
   * line read "card txn_… is not in virtual_cards" — a plausible-sounding note for an event that
   * was in fact well-formed. The tests did not catch it because every fixture invented a top-level
   * `card_id`, so they asserted our assumption rather than Swerv's format.
   *
   * `card_id` above is KEPT rather than replaced: the flat form may still appear on other charge
   * payloads, and `chargeCardId` prefers the nested one and falls back.
   */
  card?: {
    id?: string;
    business_id?: string;
    status?: string;
    /** The card's balance after the charge. Same unit question as `amount` — see amounts.ts. */
    balance?: number;
    created_at?: string;
    updated_at?: string;
  };
  /** Present on the sample; the fee's own detail line, e.g. "Card transaction charges". */
  detail?: string;
  /** Present on the sample. Unused — the charge is recorded in its own currency. */
  fiat_rate?: number;
  /** Present on the sample, e.g. "CARD". Not the same axis as `charge_type`. */
  category?: string;
  /** Present on the sample: DEBIT for a fee taken from the business wallet. */
  type?: string;
  /** Swerv charges its own fee on top of the fee, per the sample. */
  charges?: number;
}

/**
 * `data` for card.contactless.activation.
 *
 * This payload contains a one-time activation code. It must never be logged,
 * persisted in cleartext, or echoed to a client.
 */
export interface SwervContactlessActivationEventData {
  customer_id?: string;
  email?: string;
  activation_code?: string;
}
