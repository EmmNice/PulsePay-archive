/**
 * Flutterwave v3 shapes → PulsePay's domain.
 *
 * The only file allowed to know Flutterwave's field names. Everything past this
 * boundary sees PulsePay types, which is what makes the payment engine independent
 * of the provider.
 *
 * MONEY IS PARSED EXACTLY OR NOT AT ALL
 *
 *   `moneyFromProvider` returns null rather than guessing. A provider amount that
 *   cannot be represented exactly — more decimal places than the currency has,
 *   exponent notation, a non-numeric string — is a normalisation failure, and the
 *   caller must refuse to credit rather than round. Rounding somebody's money by a
 *   kobo to make a parse succeed is the kind of defect that only shows up as an
 *   unexplained reconciliation gap months later.
 */
import {
  type CurrencyCode,
  type Money,
  fromDecimalString,
  isCurrencyCode,
} from "../../../money/index.js";
import type {
  CollectionMethod,
  NormalizedInboundEvent,
  PayoutResult,
  SettlementRecord,
  VerifiedCollection,
  VerifiedCollectionStatus,
  VirtualAccountDetails,
} from "../../types.js";

/**
 * Parse a provider amount exactly.
 *
 * Handles the string and number forms v3 uses interchangeably. Returns null when
 * the value cannot be represented exactly in the currency's minor units.
 */
export function moneyFromProvider(
  value: unknown,
  currency: CurrencyCode,
): Money | null {
  if (value === null || value === undefined) return null;

  let text: string;
  if (typeof value === "string") {
    text = value.trim();
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    // Fixed notation, so a value that JSON rendered as an exponent still parses.
    text = value.toFixed(10).replace(/0+$/, "").replace(/\.$/, "");
  } else {
    return null;
  }

  try {
    return fromDecimalString(text, currency);
  } catch {
    return null;
  }
}

export function currencyFromProvider(value: unknown): CurrencyCode | null {
  return typeof value === "string" && isCurrencyCode(value.toUpperCase())
    ? (value.toUpperCase() as CurrencyCode)
    : null;
}

function dateFromProvider(value: unknown): Date | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  // v3 uses both "2026-06-10 17:48:49" and ISO 8601. The former is not valid ISO,
  // so it is normalised before parsing rather than relying on engine leniency.
  const normalised = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value.trim())
    ? `${value.trim().replace(" ", "T")}Z`
    : value.trim();
  const parsed = new Date(normalised);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function optionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  // v3 writes the literal string "N/A" where a field does not apply, e.g. the
  // expiry of a permanent virtual account. Treating that as a value would produce
  // an account that appears to expire at an unparseable date.
  if (trimmed.length === 0 || trimmed.toUpperCase() === "N/A") return null;
  return trimmed;
}

// ---------------------------------------------------------------------------
// Virtual accounts
// ---------------------------------------------------------------------------

export interface RawVirtualAccount {
  readonly account_number?: string;
  readonly bank_name?: string;
  readonly bank_code?: string;
  readonly account_status?: string;
  readonly flw_ref?: string;
  readonly order_ref?: string;
  readonly expiry_date?: string;
  readonly created_at?: string;
  readonly note?: string;
  readonly amount?: string | number;
  readonly frequency?: string | number;
}

export function normaliseVirtualAccount(
  raw: RawVirtualAccount,
  currency: CurrencyCode,
): VirtualAccountDetails | null {
  const accountNumber = optionalText(raw.account_number);
  const bankName = optionalText(raw.bank_name);
  if (!accountNumber || !bankName) return null;

  return {
    accountNumber,
    bankName,
    bankCode: optionalText(raw.bank_code),
    accountName: null,
    currency,
    /*
     * What the payer must send, which is NOT necessarily the transaction amount.
     *
     * For a dynamic account the provider returns an amount that already includes
     * its fee: a ₦100 transaction is presented to the payer as ₦102. Displaying the
     * transaction amount instead would produce an underpayment, which the provider
     * then auto-reverses.
     */
    amountToTransfer: moneyFromProvider(raw.amount, currency),
    expiresAt: dateFromProvider(optionalText(raw.expiry_date)),
    providerAccountRef: optionalText(raw.order_ref),
    providerReference: optionalText(raw.flw_ref),
    instruction: optionalText(raw.note),
  };
}

// ---------------------------------------------------------------------------
// Collections
// ---------------------------------------------------------------------------

export interface RawTransaction {
  readonly id?: number | string;
  readonly tx_ref?: string;
  readonly flw_ref?: string;
  readonly amount?: number | string;
  readonly charged_amount?: number | string;
  readonly app_fee?: number | string;
  readonly currency?: string;
  readonly status?: string;
  readonly payment_type?: string;
  readonly processor_response?: string;
  readonly created_at?: string;
  readonly customer?: { readonly email?: string };
  readonly meta?: Record<string, unknown> | null;
  readonly account_id?: number;
  readonly narration?: string;
}

/**
 * Map the provider's status onto ours.
 *
 * Anything unrecognised becomes `pending`, never `successful`. An unknown status
 * must never be the thing that releases money — and never the thing that fails a
 * payment either, since a payment marked failed is one a customer is told did not
 * happen.
 */
export function normaliseCollectionStatus(raw: unknown): VerifiedCollectionStatus {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "successful" || value === "success" || value === "completed") return "successful";
  if (value === "failed" || value === "cancelled" || value === "error") return "failed";
  return "pending";
}

function normaliseMethod(raw: unknown): CollectionMethod {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value.includes("bank_transfer") || value.includes("banktransfer")) return "bank_transfer";
  if (value.includes("ussd")) return "ussd";
  if (value.includes("mobilemoney") || value.includes("mobile_money")) return "mobile_money";
  // Card is the provider's most common `payment_type`, and is the safe default for
  // classification only — it grants nothing on its own.
  return "card";
}

/**
 * Normalise a verified collection.
 *
 * Returns null when the response cannot be trusted: no id, no reference, an
 * unrecognised currency, or an amount that will not parse exactly. The caller must
 * treat null as "do not credit", not as zero.
 */
export function normaliseVerifiedCollection(raw: RawTransaction): VerifiedCollection | null {
  const providerTransactionId = raw.id === undefined ? null : String(raw.id);
  const reference = optionalText(raw.tx_ref);
  const currency = currencyFromProvider(raw.currency);
  if (!providerTransactionId || !reference || !currency) return null;

  const amount = moneyFromProvider(raw.amount, currency);
  if (!amount) return null;

  const status = normaliseCollectionStatus(raw.status);

  return {
    providerTransactionId,
    reference,
    // Flutterwave documents flw_ref as the session id used to reconcile a
    // transaction, and it is what a bank quotes in a dispute, so it is retained as
    // a first-class field rather than left in the raw payload.
    providerSessionRef: optionalText(raw.flw_ref),
    status,
    amount,
    amountCharged: moneyFromProvider(raw.charged_amount, currency),
    providerFee: moneyFromProvider(raw.app_fee, currency),
    method: normaliseMethod(raw.payment_type),
    paidAt: dateFromProvider(raw.created_at),
    customerEmail: optionalText(raw.customer?.email),
    destinationAccountNumber: null,
    providerStatusRaw: typeof raw.status === "string" ? raw.status : "",
    declineReason: status === "failed" ? optionalText(raw.processor_response) : null,
  };
}

// ---------------------------------------------------------------------------
// Inbound webhooks
// ---------------------------------------------------------------------------

export interface RawWebhookBody {
  readonly event?: string;
  readonly "event.type"?: string;
  readonly data?: RawTransaction & {
    readonly reference?: string;
    readonly account_number?: string;
    readonly complete_message?: string;
  };
  readonly meta_data?: Record<string, unknown>;
}

/**
 * Normalise an inbound event.
 *
 * `providerEventId` is the provider's PER-TRANSACTION id, never the merchant
 * reference. On a static virtual account the provider returns the same `tx_ref` on
 * every inflow, so deduplicating on that would treat a merchant's second genuine
 * payment as a replay of the first and silently drop it.
 */
/**
 * Classify a provider event name.
 *
 * SEPARATORS ARE STRIPPED BEFORE MATCHING, and that is not cosmetic. v3 carries the
 * event name in two different fields with two different spellings: `event` uses
 * `charge.completed`, while `event.type` uses `BankTransfer_transaction` for the
 * same underlying inflow. A substring match against `bank_transfer_transaction`
 * misses the second form, and the consequence of missing it is specific and bad —
 * a genuine bank transfer arrives, is classified `ignored`, and the payment is
 * never credited with no error raised anywhere. Silent non-credit is worse than a
 * loud failure, so matching is made insensitive to the separator rather than
 * enumerating spellings and hoping the list is complete.
 *
 * A name that matches nothing is `ignored`, which is a legitimate outcome: the
 * provider may add events, and an unrecognised one must never be guessed into a
 * money movement.
 */
export function classifyEventName(eventName: string): NormalizedInboundEvent["kind"] {
  const token = eventName.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (token.includes("chargecompleted") || token.includes("banktransfertransaction")) {
    return "collection.completed";
  }
  if (token.includes("transfercompleted") || token.includes("transferdisburse")) {
    return "payout.completed";
  }
  if (token.includes("refund")) return "refund.completed";
  if (token.includes("settlement")) return "settlement.completed";
  return "ignored";
}

export function normaliseInboundEvent(body: RawWebhookBody): NormalizedInboundEvent {
  const eventName = (body.event ?? body["event.type"] ?? "").trim();
  const data = body.data ?? {};
  const currency = currencyFromProvider(data.currency);

  const providerEventId = data.id === undefined ? "" : String(data.id);
  const reference = optionalText(data.tx_ref) ?? optionalText(data.reference);

  const kind = classifyEventName(eventName);

  return {
    kind,
    providerEventId,
    reference,
    providerSessionRef: optionalText(data.flw_ref),
    /*
     * Carried for information only.
     *
     * This is the field that must never credit anything. The consumer platform once
     * fell back to the webhook body's amount when the provider's confirmation
     * carried none, which let an attacker-chosen figure win exactly when
     * verification had nothing to say. Verification is the only authority.
     */
    reportedAmount: currency ? moneyFromProvider(data.amount, currency) : null,
    destinationAccountNumber: optionalText(data.account_number),
    eventTypeRaw: eventName,
  };
}

// ---------------------------------------------------------------------------
// Payouts
// ---------------------------------------------------------------------------

export interface RawTransfer {
  readonly id?: number | string;
  readonly reference?: string;
  readonly status?: string;
  readonly amount?: number | string;
  readonly currency?: string;
  readonly fee?: number | string;
  readonly complete_message?: string;
  readonly bank_name?: string;
  readonly account_number?: string;
  readonly debit_currency?: string;
  readonly meta?: Record<string, unknown> | null;
}

/**
 * Map a transfer status.
 *
 * `NEW` means queued, not completed. Treating initiation as success would report a
 * payout as paid the instant it was accepted for processing.
 */
export function normalisePayoutStatus(raw: unknown): PayoutResult["status"] {
  const value = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (value === "SUCCESSFUL" || value === "SUCCESS") return "succeeded";
  if (value === "FAILED" || value === "ERROR") return "failed";
  if (value === "NEW" || value === "QUEUED") return "queued";
  // Anything else is in flight. Never optimistically successful.
  return "pending";
}

export function normalisePayout(raw: RawTransfer): PayoutResult | null {
  const providerPayoutId = raw.id === undefined ? null : String(raw.id);
  const reference = optionalText(raw.reference);
  const currency = currencyFromProvider(raw.currency);
  if (!providerPayoutId || !reference || !currency) return null;

  const requestedAmount = moneyFromProvider(raw.amount, currency);
  if (!requestedAmount) return null;

  const status = normalisePayoutStatus(raw.status);
  const fee = moneyFromProvider(raw.fee, currency);

  return {
    providerPayoutId,
    reference,
    status,
    requestedAmount,
    /*
     * Not populated from the create response.
     *
     * The amount actually debited differs from the amount requested once the fee and
     * VAT apply, and v3's create response does not report it. Recording the
     * requested figure as though it were the debit would make our books drift from
     * the provider's balance, so it stays null until a status read supplies it.
     */
    actualDebit: null,
    fee,
    vat: null,
    proof: null,
    providerStatusRaw: typeof raw.status === "string" ? raw.status : "",
    failureReason: status === "failed" ? optionalText(raw.complete_message) : null,
  };
}

// ---------------------------------------------------------------------------
// Settlement
// ---------------------------------------------------------------------------

export interface RawSettlement {
  readonly id?: number | string;
  readonly status?: string;
  readonly currency?: string;
  readonly gross_amount?: number | string;
  readonly net_amount?: number | string;
  readonly amount_settled?: number | string;
  readonly fee?: number | string;
  readonly app_fee?: number | string;
  readonly stamp_duty_amount?: number | string;
  readonly destination?: string;
  readonly due_date?: string;
  readonly settled_at?: string;
  readonly created_at?: string;
  readonly transaction_count?: number;
}

/**
 * Normalise a settlement record.
 *
 * READ DEFENSIVELY, ON PURPOSE. The `GET /v3/settlements` endpoint is documented but
 * its response body is not something we have read, and settlement data exists only
 * in live mode (`FLW-SETTLEMENT-APPROVAL`) so it cannot be observed in sandbox
 * either. Several plausible field names are therefore accepted, `raw` is always
 * retained, and nothing is invented: a figure that is absent stays absent rather
 * than being derived.
 *
 * This must be checked against the first real settlement before the reconciliation
 * report is trusted.
 */
export function normaliseSettlement(raw: RawSettlement): SettlementRecord | null {
  const providerSettlementId = raw.id === undefined ? null : String(raw.id);
  const currency = currencyFromProvider(raw.currency);
  if (!providerSettlementId || !currency) return null;

  const gross = moneyFromProvider(raw.gross_amount, currency);
  const net =
    moneyFromProvider(raw.net_amount, currency) ??
    moneyFromProvider(raw.amount_settled, currency);
  if (!gross || !net) return null;

  const fees: { type: string; amount: Money }[] = [];
  const chargeFee = moneyFromProvider(raw.fee ?? raw.app_fee, currency);
  if (chargeFee) fees.push({ type: "charge_fee", amount: chargeFee });
  const stampDuty = moneyFromProvider(raw.stamp_duty_amount, currency);
  if (stampDuty) fees.push({ type: "stamp_duty", amount: stampDuty });

  const destination =
    typeof raw.destination === "string" && raw.destination.toLowerCase().includes("wallet")
      ? ("wallet" as const)
      : typeof raw.destination === "string" && raw.destination.trim().length > 0
        ? ("bank_account" as const)
        : null;

  return {
    providerSettlementId,
    grossAmount: gross,
    netAmount: net,
    feeAmount: chargeFee ?? fromDecimalString("0", currency),
    providerStatusRaw: typeof raw.status === "string" ? raw.status : "",
    destination,
    dueAt: dateFromProvider(raw.due_date),
    settledAt: dateFromProvider(raw.settled_at),
    transactionCount: typeof raw.transaction_count === "number" ? raw.transaction_count : null,
    fees,
    raw,
  };
}
