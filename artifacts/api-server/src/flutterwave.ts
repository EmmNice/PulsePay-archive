/**
 * server/flutterwave.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Flutterwave v3 raw client — FALLBACK provider, scoped deliberately narrow.
 *
 * AUTHORIZED SCOPE (explicitly approved by the product owner, 2026-08-12):
 *   1. Wallet funding via ATM / debit card  → Flutterwave Standard hosted link
 *   2. Bill payments (airtime, data, electricity, cable) → Flutterwave Bills
 *
 * OUT OF SCOPE — do NOT add these here. 9PSB owns them:
 *   • Virtual account (NUBAN) provisioning
 *   • BVN / NIN identity verification
 *   • Outbound bank transfers / disbursements
 *   • Wallet statements
 * Virtual cards remain with the card issuer.
 *
 * ── Endpoint provenance ──────────────────────────────────────────────────────
 * Every path below is taken from Flutterwave's published v3 API reference, not
 * inferred. Sources:
 *   • Standard hosted checkout (POST /v3/payments):
 *     https://developer.flutterwave.com/v3.0/docs/flutterwave-standard-1
 *     Response is `{ status, message: "Hosted Link", data: { link } }`.
 *   • Verify by transaction id (GET /v3/transactions/:id/verify) and the
 *     `data.id` field used to call it:
 *     https://developer.flutterwave.com/v3.0/docs/transaction-verification
 *   • Verify by merchant reference (GET /v3/transactions/verify_by_reference):
 *     https://developer.flutterwave.com/v3.0/reference/verify-transaction-with-tx_ref
 *   • Webhook `verif-hash` header vs. dashboard secret hash:
 *     https://developer.flutterwave.com/v3.0/docs/webhooks
 *     https://flutterwave.com/us/support/integrations/what-is-a-secret-hash
 *   • Bill payment (POST /v3/billers/:biller_code/items/:item_code/payment with
 *     body { country, customer_id, reference, amount, callback_url }):
 *     https://developer.flutterwave.com/v3.0/reference/create-a-bill-payment
 *   • Bill status + `extra` token field, and the electricity biller codes:
 *     https://developer.flutterwave.com/v3.0/docs/bill-payment
 *
 * Anything not covered by those pages is NOT implemented here.
 *
 * MONEY SAFETY: this module never mutates a wallet. It returns provider facts
 * only. Amount comparison helpers work in integer kobo to avoid float drift.
 */

import crypto from "crypto";
import { toKobo as moneyToKobo } from "./money";

// ── Config ────────────────────────────────────────────────────────────────────

const FLW_BASE_URL = (process.env.FLW_BASE_URL || "https://api.flutterwave.com").replace(/\/+$/, "");
const FLW_SECRET_KEY = process.env.FLW_SECRET_KEY || "";
/** Dashboard-configured secret hash used to authenticate inbound webhooks. */
const FLW_SECRET_HASH = process.env.FLW_SECRET_HASH || "";

/** True once a secret key exists. Card funding + bills stay dark until then. */
export const flutterwaveEnabled = !!FLW_SECRET_KEY;
/** Live keys are prefixed FLWSECK- (test keys are FLWSECK_TEST-). */
export const flutterwaveIsLive =
  FLW_SECRET_KEY.startsWith("FLWSECK-") && !FLW_SECRET_KEY.includes("_TEST");
/** Uniform name consumed by the bills dispatcher. */
export const billProviderEnabled = flutterwaveEnabled;

const REQUEST_TIMEOUT_MS = parseInt(process.env.FLW_REQUEST_TIMEOUT_MS || "30000", 10);

if (!flutterwaveEnabled) {
  console.warn(
    "[Flutterwave] FLW_SECRET_KEY not set — card funding and bill fallback are disabled.",
  );
}
if (flutterwaveEnabled && !FLW_SECRET_HASH) {
  console.warn(
    "[Flutterwave] FLW_SECRET_HASH not set — inbound webhooks will be REJECTED. " +
      "Set it to the Secret Hash configured on your Flutterwave dashboard.",
  );
}

// ── Transport ─────────────────────────────────────────────────────────────────

/** Standard Flutterwave v3 envelope. */
export interface FlwEnvelope<T = any> {
  status: string; // "success" | "error"
  message: string;
  data: T;
}

export class FlutterwaveError extends Error {
  readonly httpStatus: number;
  readonly raw: unknown;
  constructor(message: string, httpStatus: number, raw?: unknown) {
    super(message);
    this.name = "FlutterwaveError";
    this.httpStatus = httpStatus;
    this.raw = raw;
  }
}

/**
 * Is a failed Flutterwave call INDETERMINATE — i.e. we cannot know whether a vend happened?
 *
 * The distinction decides whether a bill may be refunded. Flutterwave answering with a structured
 * error (a 4xx like "Please enable IP Whitelisting", or "Transaction not found") means it RECEIVED
 * and REJECTED the request — no vend occurred, so it is a DEFINITIVE failure and the wallet is safe
 * to refund. Only a transport failure (`httpStatus === 0`) or a 5xx — where Flutterwave might have
 * processed the request before erroring — is indeterminate and must be left pending for requery.
 *
 * A non-Flutterwave error (an unexpected shape) is treated as indeterminate: never refund on a
 * signal we do not understand.
 */
export function isIndeterminateFlwError(err: unknown): boolean {
  if (!(err instanceof FlutterwaveError)) return true;
  return err.httpStatus === 0 || err.httpStatus >= 500;
}

async function flwRequest<T = any>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<FlwEnvelope<T>> {
  if (!flutterwaveEnabled) {
    throw new FlutterwaveError("Flutterwave is not configured (FLW_SECRET_KEY missing)", 503);
  }

  const url = `${FLW_BASE_URL}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${FLW_SECRET_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err: any) {
    // Network failure / timeout — caller must treat this as INDETERMINATE, never
    // as a failure that justifies refunding a wallet.
    throw new FlutterwaveError(
      `Flutterwave request failed (${method} ${path}): ${err?.message || String(err)}`,
      0,
      err,
    );
  }

  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new FlutterwaveError(
      `Flutterwave returned non-JSON response (${res.status}) for ${method} ${path}`,
      res.status,
      text.slice(0, 500),
    );
  }

  const ok = res.ok && String(data?.status ?? "").toLowerCase() !== "error";
  if (!ok) {
    throw new FlutterwaveError(
      data?.message || `Flutterwave ${method} ${path} failed with HTTP ${res.status}`,
      res.status,
      data,
    );
  }

  return data as FlwEnvelope<T>;
}

// ── Money helpers (integer minor units — no float comparison) ─────────────────

/**
 * Convert a naira value (number or numeric string) to integer kobo.
 * Uses string parsing rather than `* 100` so 24900.07 can never become
 * 2490006.9999. Throws on malformed input rather than silently coercing.
 */
/**
 * Kobo conversion, delegated to the shared money module (Module 5A) so there is
 * exactly ONE definition of how naira becomes an exact integer.
 *
 * The wrapper survives only to preserve the FlutterwaveError type that this
 * module's callers already handle.
 */
export function toKobo(value: number | string): number {
  try {
    return moneyToKobo(value);
  } catch (e: any) {
    throw new FlutterwaveError(e?.message ?? `Cannot convert "${value}" to kobo`, 0);
  }
}

/** Exact settled-amount check in integer kobo. Never uses float equality. */
export function amountMatches(expected: number | string, settled: number | string): boolean {
  try {
    return toKobo(expected) === toKobo(settled);
  } catch {
    return false;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. CARD / ATM WALLET FUNDING — Flutterwave Standard (hosted link)
// ═════════════════════════════════════════════════════════════════════════════
//
// We use the server-to-server Standard endpoint, which returns a hosted
// checkout URL. The mobile/web client merely opens that URL — no Flutterwave
// client-side SDK is embedded anywhere, which keeps the "frontend separation"
// mandate intact.

export interface InitCardFundingParams {
  /** Our own unique reference. Persist it as pending BEFORE calling this. */
  txRef: string;
  amountNgn: number;
  email: string;
  /** Where Flutterwave sends the user back to after payment. */
  redirectUrl: string;
  customerName?: string;
  phoneNumber?: string;
  /** Echoed back on verify/webhook — use it to bind the charge to a user. */
  meta?: Record<string, unknown>;
}

export interface InitCardFundingResult {
  /** Hosted checkout URL to hand to the client. */
  paymentLink: string;
  txRef: string;
}

/**
 * Create a hosted card-payment link. Amount is sent as a plain naira value
 * because Flutterwave's Standard endpoint expects major units.
 */
export async function initCardFunding(
  p: InitCardFundingParams,
): Promise<InitCardFundingResult> {
  const env = await flwRequest<{ link: string }>("POST", "/v3/payments", {
    tx_ref: p.txRef,
    amount: p.amountNgn,
    currency: "NGN",
    redirect_url: p.redirectUrl,
    // Restrict to card only — this route exists specifically for ATM/debit card
    // funding. Bank-transfer funding belongs to 9PSB virtual accounts.
    payment_options: "card",
    customer: {
      email: p.email,
      ...(p.phoneNumber ? { phonenumber: p.phoneNumber } : {}),
      ...(p.customerName ? { name: p.customerName } : {}),
    },
    customizations: {
      title: "PulsePay Wallet Funding",
    },
    ...(p.meta ? { meta: p.meta } : {}),
  });

  const link = env?.data?.link;
  if (!link) {
    throw new FlutterwaveError("Flutterwave did not return a hosted payment link", 502, env);
  }
  return { paymentLink: link, txRef: p.txRef };
}

/** Normalized outcome of a card charge, as confirmed by Flutterwave. */
export interface CardChargeStatus {
  /** Flutterwave's own transaction id (data.id). */
  providerTxId: string;
  /** Our reference (tx_ref). */
  txRef: string;
  /** Flutterwave's flw_ref. */
  flwRef?: string;
  /** Normalized: only SUCCESSFUL means "settled — safe to credit". */
  status: "SUCCESSFUL" | "PENDING" | "FAILED";
  /** Raw provider status string, for logging. */
  rawStatus: string;
  /** Settled amount in NAIRA as reported by the provider. */
  amount: string;
  /** Amount actually credited to the merchant balance, when present. */
  amountSettled?: string;
  currency: string;
  /** Card-charge response code; "00" indicates success. */
  chargeCode?: string;
  customerEmail?: string;
  /** Card metadata, useful for the ledger's payment-source telemetry. */
  cardLast4?: string;
  cardIssuer?: string;
  cardType?: string;
  /**
   * The reusable charge authorization, when Flutterwave issues one.
   *
   * `data.card.token` on a successful card charge: a merchant-scoped handle that can be
   * charged again without the card being present. It is what makes one-tap funding
   * possible, and it is a BEARER CREDENTIAL — anyone holding it can debit the customer.
   *
   * So it is surfaced here but must never be logged, never returned to a client, and
   * never stored in clear. See `fundingCards` in the schema for how it is kept.
   *
   * Optional because it is absent on every non-card channel and on failed charges, and
   * because Flutterwave omits it for cards the issuer will not let us tokenize.
   */
  cardToken?: string;
  /** Expiry of the tokenized card, for display in the picker. */
  cardExpiryMonth?: string;
  cardExpiryYear?: string;
  meta?: Record<string, unknown>;
  raw: unknown;
}

function normalizeChargeStatus(raw: string): "SUCCESSFUL" | "PENDING" | "FAILED" {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "successful") return "SUCCESSFUL";
  // Flutterwave uses "pending" for un-settled charges awaiting authorization.
  if (s === "pending" || s === "processing") return "PENDING";
  return "FAILED";
}

function mapVerifyPayload(d: any, raw: unknown): CardChargeStatus {
  return {
    providerTxId: String(d?.id ?? ""),
    txRef: String(d?.tx_ref ?? ""),
    flwRef: d?.flw_ref ? String(d.flw_ref) : undefined,
    status: normalizeChargeStatus(d?.status),
    rawStatus: String(d?.status ?? ""),
    // Keep as string — callers convert to kobo for exact comparison.
    amount: String(d?.amount ?? "0"),
    amountSettled: d?.amount_settled !== undefined ? String(d.amount_settled) : undefined,
    currency: String(d?.currency ?? "NGN"),
    chargeCode: d?.processor_response ? undefined : (d?.charge_code ? String(d.charge_code) : undefined),
    customerEmail: d?.customer?.email ? String(d.customer.email) : undefined,
    cardLast4: d?.card?.last_4digits ? String(d.card.last_4digits) : undefined,
    cardIssuer: d?.card?.issuer ? String(d.card.issuer) : undefined,
    cardType: d?.card?.type ? String(d.card.type) : undefined,
    /*
     * Flutterwave has moved this field twice across v3 responses: verify returns it as
     * `card.token`, while some charge responses nest it under `card.authorization.token`
     * or return a top-level `authorization`. All three are read, first match wins, so a
     * response shape change degrades to "no token" — one-tap funding is simply not
     * offered — rather than to a wrong token being stored against a card.
     */
    cardToken:
      firstNonEmpty(
        d?.card?.token,
        d?.card?.authorization?.token,
        d?.authorization?.token,
      ) ?? undefined,
    cardExpiryMonth: firstNonEmpty(d?.card?.expiry_month, d?.card?.expiryMonth) ?? undefined,
    cardExpiryYear: firstNonEmpty(d?.card?.expiry_year, d?.card?.expiryYear) ?? undefined,
    meta: (d?.meta ?? undefined) as Record<string, unknown> | undefined,
    raw,
  };
}

/**
 * The first of several candidate provider fields that carries a usable string.
 *
 * Provider payloads shift field names between versions, and the alternative to this is a
 * chain of `??` that silently accepts `""` — which for a card token would mean storing an
 * empty credential and offering the customer a saved card that can never be charged.
 * Blank, whitespace and non-strings are all treated as absent.
 */
function firstNonEmpty(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (typeof c !== "string" && typeof c !== "number") continue;
    const s = String(c).trim();
    if (s) return s;
  }
  return null;
}

/**
 * Charge a previously saved card token.
 *
 * ## Why this is here at all
 *
 * The rule at the top of this module is that only documented, in-scope Flutterwave
 * surfaces are implemented. This is one: `POST /v3/tokenized-charges` is how a stored
 * `card.token` is reused, and it is the whole mechanism behind one-tap funding.
 *
 * ## Why it returns the same shape as a fresh charge
 *
 * A tokenized charge either settles or it does not, exactly like a hosted-link charge, and
 * the caller has to make the same decision from the answer. Returning `CardChargeStatus`
 * means the credit path does not care which of the two produced the money — there is one
 * place that decides "settled, safe to credit", not two that could disagree.
 */
export async function chargeSavedCard(input: {
  token: string;
  email: string;
  amountNgn: number;
  txRef: string;
  /** The customer's own name, so the provider's receipt greets them and not the merchant. */
  customerName?: string;
  /** Forwarded to the provider and echoed back on verify — carries the beneficiary. */
  metadata?: Record<string, unknown>;
}): Promise<CardChargeStatus> {
  const env = await flwRequest<any>("POST", "/v3/tokenized-charges", {
    token: input.token,
    currency: "NGN",
    // Flutterwave expects a number here; the caller has already validated the bounds.
    amount: input.amountNgn,
    email: input.email,
    // Greets the payer by name on the provider's own receipt. Omitted when we have no name rather
    // than sent blank, so the provider falls back to its own default rather than an empty greeting.
    ...(input.customerName ? { fullname: input.customerName } : {}),
    tx_ref: input.txRef,
    ...(input.metadata ? { meta: input.metadata } : {}),
  });
  const d = env?.data;
  if (!d) {
    throw new FlutterwaveError("Flutterwave returned no data for the tokenized charge", 502, env);
  }
  return mapVerifyPayload(d, env);
}

/**
 * Server-to-server verification by Flutterwave transaction id.
 * This is the authoritative check — the ONLY thing that may authorize a credit.
 */
export async function verifyTransactionById(providerTxId: string | number): Promise<CardChargeStatus> {
  const env = await flwRequest<any>("GET", `/v3/transactions/${encodeURIComponent(String(providerTxId))}/verify`);
  return mapVerifyPayload(env?.data, env);
}

/**
 * Server-to-server verification by OUR reference (tx_ref). Used on the redirect
 * callback path, where we may not have been handed a provider id.
 */
export async function verifyTransactionByReference(txRef: string): Promise<CardChargeStatus> {
  const env = await flwRequest<any>(
    "GET",
    `/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`,
  );
  return mapVerifyPayload(env?.data, env);
}

// ═════════════════════════════════════════════════════════════════════════════
// 2. WEBHOOKS — `verif-hash` authentication
// ═════════════════════════════════════════════════════════════════════════════
//
// Flutterwave does NOT HMAC the body. It sends the dashboard-configured secret
// hash verbatim in the `verif-hash` header. So verification is a constant-time
// equality check against our configured value.

/**
 * Authenticate an inbound Flutterwave webhook.
 * Fails closed: no configured hash or no header ⇒ rejected.
 */
export function verifyWebhookSignature(headerValue: string | undefined | null): boolean {
  if (!FLW_SECRET_HASH) return false;
  if (!headerValue) return false;

  const a = Buffer.from(String(headerValue));
  const b = Buffer.from(FLW_SECRET_HASH);
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** Shape of the bits of a webhook payload we actually consume. */
export interface FlwWebhookEvent {
  /** e.g. "charge.completed", "transfer.completed" */
  event: string;
  providerTxId?: string;
  txRef?: string;
  flwRef?: string;
  rawStatus?: string;
  amount?: string;
  currency?: string;
}

export function parseWebhookEvent(payload: Record<string, any>): FlwWebhookEvent {
  const d = payload?.data ?? {};
  return {
    event: String(payload?.event ?? payload?.["event.type"] ?? ""),
    providerTxId: d?.id !== undefined ? String(d.id) : undefined,
    txRef: d?.tx_ref ? String(d.tx_ref) : undefined,
    flwRef: d?.flw_ref ? String(d.flw_ref) : undefined,
    rawStatus: d?.status ? String(d.status) : undefined,
    amount: d?.amount !== undefined ? String(d.amount) : undefined,
    currency: d?.currency ? String(d.currency) : undefined,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// 3. BILLS — airtime, data, electricity, cable
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Electricity biller codes, published in Flutterwave's bill-payment guide.
 * Kept here as a convenience map for admin catalog seeding only — the actual
 * biller/item codes used at vend time come from the admin-managed product map,
 * so nothing here is load-bearing for money movement.
 * Source: https://developer.flutterwave.com/v3.0/docs/bill-payment
 */
export const FLW_ELECTRICITY_BILLERS: Record<string, string> = {
  EKEDC: "BIL112",
  IKEDC: "BIL113",
  IBEDC: "BIL114",
  EEDC: "BIL115",
  PHED: "BIL116",
  BEDC: "BIL117",
  YEDC: "BIL118",
  KEDC: "BIL119",
  KEDCO: "BIL120",
  AEDC: "BIL204",
};

/** GET /v3/bill-categories — catalog discovery for the admin panel. */
export async function getBillCategories(): Promise<any[]> {
  const env = await flwRequest<any[]>("GET", "/v3/bill-categories");
  return Array.isArray(env?.data) ? env.data : [];
}

/**
 * Validate a customer identifier (meter / smartcard) before vending.
 * GET /v3/bill-items/:item_code/validate?code=:biller_code&customer=:customer
 */
export async function validateBillCustomer(params: {
  billerCode: string;
  itemCode: string;
  customer: string;
}): Promise<{ name?: string; valid: boolean; raw: unknown }> {
  const env = await flwRequest<any>(
    "GET",
    `/v3/bill-items/${encodeURIComponent(params.itemCode)}/validate` +
      `?code=${encodeURIComponent(params.billerCode)}` +
      `&customer=${encodeURIComponent(params.customer)}`,
  );
  const d = env?.data ?? {};
  return {
    name: d?.name ? String(d.name) : undefined,
    valid: String(env?.status ?? "").toLowerCase() === "success",
    raw: env,
  };
}

export interface FlwVendParams {
  billerCode: string;
  itemCode: string;
  /** Meter number / phone number / smartcard number. */
  customerId: string;
  amountNgn: number;
  /** Our deterministic reference — drives idempotency. */
  reference: string;
  country?: string;
  callbackUrl?: string;
}

export interface FlwVendResult {
  /** Normalized vend outcome. INDETERMINATE means "do NOT refund yet". */
  status: "SUCCESS" | "PENDING" | "FAILED";
  rawStatus: string;
  /** Flutterwave's own reference for the bill (flw_ref). */
  providerRef?: string;
  /** Our reference as echoed back (tx_ref). */
  txRef?: string;
  /** Prepaid meter token, when the provider returns one. */
  token?: string;
  message?: string;
  raw: unknown;
}

function normalizeBillStatus(raw: string): "SUCCESS" | "PENDING" | "FAILED" {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "successful" || s === "success" || s === "completed") return "SUCCESS";
  if (s === "pending" || s === "processing" || s === "in-progress" || s === "in_progress") return "PENDING";
  return "FAILED";
}

/**
 * POST /v3/billers/:biller_code/items/:item_code/payment
 * Body fields (country, customer_id, reference, amount, callback_url) are those
 * documented as required on the "Create a Bill Payment" reference page.
 */
export async function vendBill(p: FlwVendParams): Promise<FlwVendResult> {
  const env = await flwRequest<any>(
    "POST",
    `/v3/billers/${encodeURIComponent(p.billerCode)}/items/${encodeURIComponent(p.itemCode)}/payment`,
    {
      country: p.country || "NG",
      customer_id: p.customerId,
      reference: p.reference,
      amount: p.amountNgn,
      ...(p.callbackUrl ? { callback_url: p.callbackUrl } : {}),
    },
  );

  const d = env?.data ?? {};
  return {
    status: normalizeBillStatus(d?.status ?? env?.status),
    rawStatus: String(d?.status ?? env?.status ?? ""),
    providerRef: d?.flw_ref ? String(d.flw_ref) : undefined,
    txRef: d?.tx_ref ? String(d.tx_ref) : undefined,
    token: d?.extra ? String(d.extra) : undefined,
    message: env?.message ? String(env.message) : undefined,
    raw: env,
  };
}

/**
 * GET /v3/bills/:reference — bill status requery.
 * Per Flutterwave's guide, a prepaid meter token arrives in the `extra` field.
 */
export async function getBillStatus(reference: string): Promise<FlwVendResult> {
  let env: any;
  try {
    env = await flwRequest<any>("GET", `/v3/bills/${encodeURIComponent(reference)}`);
  } catch (err) {
    /*
     * A DEFINITIVE error on the requery — most importantly "Transaction not found" (a 4xx) — means
     * Flutterwave has no record of this vend. It never happened, so it is FAILED and safe to refund,
     * rather than a throw the reconciler swallows and leaves pending for ever. An INDETERMINATE
     * error (network/5xx) is re-thrown so the bill stays pending and is requeried again.
     */
    if (!isIndeterminateFlwError(err)) {
      return {
        status: "FAILED",
        rawStatus: err instanceof FlutterwaveError ? err.message : "error",
        raw: err instanceof FlutterwaveError ? err.raw : null,
      };
    }
    throw err;
  }
  const d = env?.data ?? {};
  return {
    status: normalizeBillStatus(d?.status ?? env?.status),
    rawStatus: String(d?.status ?? env?.status ?? ""),
    providerRef: d?.flw_ref ? String(d.flw_ref) : undefined,
    txRef: d?.tx_ref ? String(d.tx_ref) : undefined,
    token: d?.extra ? String(d.extra) : undefined,
    message: env?.message ? String(env.message) : undefined,
    raw: env,
  };
}

// ── Health ────────────────────────────────────────────────────────────────────

/** Read-only connectivity probe used by /api/diag/flutterwave. */
export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  if (!flutterwaveEnabled) return { ok: false, message: "FLW_SECRET_KEY not configured" };
  try {
    await getBillCategories();
    return { ok: true, message: `Flutterwave reachable (${flutterwaveIsLive ? "LIVE" : "test"} key)` };
  } catch (err: any) {
    return { ok: false, message: err?.message || "Flutterwave unreachable" };
  }
}
