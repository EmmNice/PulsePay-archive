import crypto from "crypto";
import { toKobo as moneyToKobo } from "./money";

const FLW_BASE_URL = (process.env.FLW_BASE_URL || "https://api.flutterwave.com").replace(/\/+$/, "");
const FLW_SECRET_KEY = process.env.FLW_SECRET_KEY || "";
const FLW_SECRET_HASH = process.env.FLW_SECRET_HASH || "";

export const flutterwaveEnabled = !!FLW_SECRET_KEY;
export const flutterwaveIsLive =
  FLW_SECRET_KEY.startsWith("FLWSECK-") && !FLW_SECRET_KEY.includes("_TEST");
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

export interface FlwEnvelope<T = any> {
  status: string;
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

export function toKobo(value: number | string): number {
  try {
    return moneyToKobo(value);
  } catch (e: any) {
    throw new FlutterwaveError(e?.message ?? `Cannot convert "${value}" to kobo`, 0);
  }
}

export function amountMatches(expected: number | string, settled: number | string): boolean {
  try {
    return toKobo(expected) === toKobo(settled);
  } catch {
    return false;
  }
}

export interface InitCardFundingParams {
  txRef: string;
  amountNgn: number;
  email: string;
  redirectUrl: string;
  customerName?: string;
  phoneNumber?: string;
  meta?: Record<string, unknown>;
}

export interface InitCardFundingResult {
  paymentLink: string;
  txRef: string;
}

export async function initCardFunding(
  p: InitCardFundingParams,
): Promise<InitCardFundingResult> {
  const env = await flwRequest<{ link: string }>("POST", "/v3/payments", {
    tx_ref: p.txRef,
    amount: p.amountNgn,
    currency: "NGN",
    redirect_url: p.redirectUrl,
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

export interface CardChargeStatus {
  providerTxId: string;
  txRef: string;
  flwRef?: string;
  status: "SUCCESSFUL" | "PENDING" | "FAILED";
  rawStatus: string;
  amount: string;
  /** What the card was actually charged: amount + fee when the customer bears the fee. */
  chargedAmount?: string;
  /** Flutterwave's processing fee on this charge. */
  appFee?: string;
  amountSettled?: string;
  currency: string;
  chargeCode?: string;
  customerEmail?: string;
  cardLast4?: string;
  cardIssuer?: string;
  cardType?: string;
  cardToken?: string;
  cardExpiryMonth?: string;
  cardExpiryYear?: string;
  meta?: Record<string, unknown>;
  raw: unknown;
}

function normalizeChargeStatus(raw: string): "SUCCESSFUL" | "PENDING" | "FAILED" {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "successful") return "SUCCESSFUL";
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
    amount: String(d?.amount ?? "0"),
    chargedAmount: d?.charged_amount !== undefined && d?.charged_amount !== null ? String(d.charged_amount) : undefined,
    appFee: d?.app_fee !== undefined && d?.app_fee !== null ? String(d.app_fee) : undefined,
    amountSettled: d?.amount_settled !== undefined ? String(d.amount_settled) : undefined,
    currency: String(d?.currency ?? "NGN"),
    chargeCode: d?.processor_response ? undefined : (d?.charge_code ? String(d.charge_code) : undefined),
    customerEmail: d?.customer?.email ? String(d.customer.email) : undefined,
    cardLast4: d?.card?.last_4digits ? String(d.card.last_4digits) : undefined,
    cardIssuer: d?.card?.issuer ? String(d.card.issuer) : undefined,
    cardType: d?.card?.type ? String(d.card.type) : undefined,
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

function firstNonEmpty(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (typeof c !== "string" && typeof c !== "number") continue;
    const s = String(c).trim();
    if (s) return s;
  }
  return null;
}

export async function chargeSavedCard(input: {
  token: string;
  email: string;
  amountNgn: number;
  txRef: string;
  customerName?: string;
  metadata?: Record<string, unknown>;
}): Promise<CardChargeStatus> {
  const env = await flwRequest<any>("POST", "/v3/tokenized-charges", {
    token: input.token,
    currency: "NGN",
    amount: input.amountNgn,
    email: input.email,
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
 * What Flutterwave will charge for a card collection of `amountNgn`, before it happens.
 * `chargeAmount` is what the customer's card pays when the customer bears the fee.
 */
export async function getCardCollectionFee(amountNgn: number): Promise<{ fee: number; chargeAmount: number }> {
  const env = await flwRequest<any>(
    "GET",
    `/v3/transactions/fee?amount=${encodeURIComponent(String(amountNgn))}&currency=NGN&payment_type=card`,
  );
  const fee = Number(env?.data?.fee);
  const chargeAmount = Number(env?.data?.charge_amount);
  if (!Number.isFinite(fee) || fee < 0 || !Number.isFinite(chargeAmount) || chargeAmount < amountNgn) {
    throw new FlutterwaveError("Flutterwave returned no usable fee quote", 502, env);
  }
  return { fee, chargeAmount };
}

/**
 * The most PulsePay may credit for a successful card collection: never more than Flutterwave
 * settles to us.
 *
 * With "customer pays the fee" set on the Flutterwave account, the card is charged amount + fee
 * and the full amount is settled, so the full amount is credited. If the merchant bore the fee
 * instead (the setting was switched off), the settled figure is less than the amount, and that
 * settled figure is what is credited, so a top-up can never cost PulsePay its processing fee.
 */
export function creditableCardAmount(s: {
  amount: string | number;
  chargedAmount?: string | number;
  appFee?: string | number;
  amountSettled?: string | number;
}): { credit: number; merchantBoreFee: boolean; fee: number } {
  const kobo = (v: string | number | undefined) => (v === undefined || v === "" ? null : moneyToKobo(v));
  const amount = kobo(s.amount) ?? 0;
  const charged = kobo(s.chargedAmount) ?? amount;
  const fee = Math.max(0, kobo(s.appFee) ?? 0);
  const settled = kobo(s.amountSettled);
  const customerPaidFee = fee === 0 || charged >= amount + fee;
  let credit = amount;
  if (!customerPaidFee) credit = Math.min(amount, settled ?? amount - fee);
  if (settled !== null && settled > 0) credit = Math.min(credit, settled);
  credit = Math.max(0, credit);
  return { credit: credit / 100, merchantBoreFee: credit < amount, fee: fee / 100 };
}

export async function verifyTransactionById(providerTxId: string | number): Promise<CardChargeStatus> {
  const env = await flwRequest<any>("GET", `/v3/transactions/${encodeURIComponent(String(providerTxId))}/verify`);
  return mapVerifyPayload(env?.data, env);
}

export async function verifyTransactionByReference(txRef: string): Promise<CardChargeStatus> {
  const env = await flwRequest<any>(
    "GET",
    `/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`,
  );
  return mapVerifyPayload(env?.data, env);
}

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

export interface FlwWebhookEvent {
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

export async function getBillCategories(): Promise<any[]> {
  const env = await flwRequest<any[]>("GET", "/v3/bill-categories");
  return Array.isArray(env?.data) ? env.data : [];
}

const DATA_BUNDLES_TTL_MS = 30 * 60 * 1000;
let dataBundlesCache: { items: any[]; at: number } | null = null;

/** Every Nigerian data-bundle item Flutterwave sells, cached for 30 minutes. */
export async function getDataBundleItems(): Promise<any[]> {
  if (dataBundlesCache && Date.now() - dataBundlesCache.at < DATA_BUNDLES_TTL_MS) {
    return dataBundlesCache.items;
  }
  const env = await flwRequest<any[]>("GET", "/v3/bill-categories?data_bundle=1&country=NG");
  const items = Array.isArray(env?.data) ? env.data : [];
  if (items.length) dataBundlesCache = { items, at: Date.now() };
  return items;
}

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
  customerId: string;
  amountNgn: number;
  reference: string;
  country?: string;
  callbackUrl?: string;
}

export interface FlwVendResult {
  status: "SUCCESS" | "PENDING" | "FAILED";
  rawStatus: string;
  providerRef?: string;
  txRef?: string;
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

export async function getBillStatus(reference: string): Promise<FlwVendResult> {
  let env: any;
  try {
    env = await flwRequest<any>("GET", `/v3/bills/${encodeURIComponent(reference)}`);
  } catch (err) {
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

export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  if (!flutterwaveEnabled) return { ok: false, message: "FLW_SECRET_KEY not configured" };
  try {
    await getBillCategories();
    return { ok: true, message: `Flutterwave reachable (${flutterwaveIsLive ? "LIVE" : "test"} key)` };
  } catch (err: any) {
    return { ok: false, message: err?.message || "Flutterwave unreachable" };
  }
}
