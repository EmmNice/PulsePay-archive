import { paymentConfig } from "./payment/config/PaymentConfig";

export const suregiftsBaseUrl = () => paymentConfig.suregifts.baseUrl;
export const suregiftsConfigured = () => paymentConfig.suregifts.enabled;
export const suregiftsSandboxMode = () => !paymentConfig.suregifts.isLive;

const TIMEOUT_READ_MS = Number.parseInt(process.env.SUREGIFTS_READ_TIMEOUT_MS ?? "15000", 10);
const TIMEOUT_WRITE_MS = Number.parseInt(
  process.env.SUREGIFTS_WRITE_TIMEOUT_MS ?? process.env.PAYMENT_REQUEST_TIMEOUT_MS ?? "30000",
  10,
);

export const suregiftsTimeoutMs = (method: "GET" | "POST") =>
  method === "POST" ? TIMEOUT_WRITE_MS : TIMEOUT_READ_MS;

export function isSuregiftsTimeout(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: string }).code === "ETIMEDOUT";
}

export class SuregiftsError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "SuregiftsError";
  }
}

export function suregiftsOrderReference(transactionId: number, random = randomTail()): string {
  return `VCH-${transactionId}-${random}`;
}

function randomTail(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 6)
    .toUpperCase();
}

export function isSuregiftsOrderReference(value: unknown): value is string {
  return typeof value === "string" && /^VCH-\d+-[A-Z0-9]{6}$/.test(value);
}

export interface SuregiftsEnvelope<T = unknown> {
  data?: T | null;
  statusCode?: string | null;
  message?: string | null;
  [k: string]: unknown;
}

export interface SuregiftsVoucher {
  value?: number | null;
  serial?: number | string | null;
  code?: string | null;
  pin?: string | null;
  expiryDate?: string | null;
  status?: string | null;
}

export interface SuregiftsOrder {
  orderNumber?: string | null;
  reference?: string | null;
  status?: string | null;
  vouchers?: SuregiftsVoucher[] | null;
}

export interface SuregiftsProduct {
  code?: string | null;
  name?: string | null;
  imageUrl?: string | null;
  description?: string | null;
  currency?: string | null;
  minValue?: number | null;
  maxValue?: number | null;
  denominations?: number[] | null;
  redemptionDetails?: string[] | null;
  countries?: string[] | null;
  stores?: string[] | null;
  categories?: string[] | null;
  validity?: { type?: string | null; value?: number | null } | null;
  [k: string]: unknown;
}

export interface SuregiftsWallet {
  balance?: number | null;
  currency?: string | null;
}

async function suregiftsFetch(
  path: string,
  method: "GET" | "POST",
  body: Record<string, unknown> | null,
  label: string,
): Promise<{ httpStatus: number; envelope: SuregiftsEnvelope; raw: string }> {
  const cfg = paymentConfig.suregifts;
  if (!cfg.enabled) {
    throw new SuregiftsError(
      `SureGifts ${label} attempted with no credentials configured ` +
        `(SUREGIFTS_PUBLIC_KEY / SUREGIFTS_SECRET_KEY)`,
      null,
      null,
    );
  }

  const deadline = suregiftsTimeoutMs(method);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadline);
  try {
    const res = await fetch(`${cfg.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString("base64")}`,
        Accept: "application/json",
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const raw = await res.text();
    let envelope: SuregiftsEnvelope = {};
    try {
      envelope = raw ? (JSON.parse(raw) as SuregiftsEnvelope) : {};
    } catch {
      console.warn(
        `[SureGifts] ${label}: unparseable body (HTTP ${res.status}): ${raw.slice(0, 200)}`,
      );
    }
    return { httpStatus: res.status, envelope, raw };
  } catch (err: any) {
    if (err?.name === "AbortError") {
      const e = new SuregiftsError(
        `SureGifts ${label} timed out after ${deadline}ms`,
        null,
        null,
      ) as SuregiftsError & { code: string };
      (e as any).code = "ETIMEDOUT";
      throw e;
    }
    throw new SuregiftsError(
      `SureGifts ${label} failed: ${String(err?.message ?? err)}`,
      null,
      null,
    );
  } finally {
    clearTimeout(timer);
  }
}

export type SuregiftsVerdict =
  | "ISSUED"
  | "PENDING"
  | "FAILED"
  | "NO_ATTEMPT"
  | "INDETERMINATE";

export interface SuregiftsClassification {
  verdict: SuregiftsVerdict;
  reason: string;
  statusCode: string | null;
  order: SuregiftsOrder | null;
  floatExhausted?: boolean;
}

const ORDER_STATUS_VERDICT: Record<string, SuregiftsVerdict> = {
  COMPLETED: "ISSUED",
  PROCESSING: "PENDING",
  PARTIALLY_COMPLETED: "PENDING",
  FAILED: "FAILED",
  CANCELED: "FAILED",
};

export const SUREGIFTS_STATUS_MEANING: Record<string, string> = {
  "00": "OK",
  "01": "Invalid request",
  "02": "Insufficient Wallet balance",
  "04": "Duplicate reference",
  "10": "Invalid amount",
  "24": "Server error",
  "27": "Product not found",
  "28": "Product not available",
  "40": "Order not found",
};

const ORDER_NOT_FOUND_CODE = "40";
const DUPLICATE_REFERENCE_CODE = "04";

const NO_ATTEMPT_CODES: Record<string, string> = {
  "01": "the request was rejected as malformed",
  "10": "the amount was rejected — check the product's denominations and min/max before ordering",
  "27": "the product code does not exist",
  "28": "the product is not currently available (out of stock or delisted)",
};

function classifyBusinessCode(
  code: string,
  message: string,
  order: SuregiftsOrder | null,
  opts: { requery?: boolean },
): SuregiftsClassification | null {
  const named = SUREGIFTS_STATUS_MEANING[code];
  const suffix = `statusCode ${code}${named ? ` (${named})` : ""}${message ? ` — ${message}` : ""}`;

  if (code === "02") {
    return {
      verdict: "NO_ATTEMPT",
      reason:
        `OUR gift-card float with the provider is empty, so no voucher was minted: ${suffix}. ` +
        `Refund is safe. Every further purchase will fail identically until the float is topped up — ` +
        `this is an operator emergency, not a customer problem, and the customer must NOT be told ` +
        `their own balance was insufficient.`,
      statusCode: code,
      order,
      floatExhausted: true,
    };
  }

  if (NO_ATTEMPT_CODES[code]) {
    return {
      verdict: "NO_ATTEMPT",
      reason: `No order was created — ${NO_ATTEMPT_CODES[code]}: ${suffix}`,
      statusCode: code,
      order,
    };
  }

  if (code === "24") {
    return {
      verdict: "INDETERMINATE",
      reason:
        `Provider server error — this does NOT establish whether an order was created, so the ` +
        `reference must be requeried rather than refunded: ${suffix}`,
      statusCode: code,
      order,
    };
  }

  if (code === ORDER_NOT_FOUND_CODE) {
    return opts.requery
      ? {
          verdict: "FAILED",
          reason: `Requery: provider has no order under our reference — ${suffix}`,
          statusCode: code,
          order: null,
        }
      : {
          verdict: "INDETERMINATE",
          reason:
            `Create returned "order not found", which is not a meaningful answer to a create and ` +
            `so is not treated as one: ${suffix}`,
          statusCode: code,
          order,
        };
  }

  if (code === DUPLICATE_REFERENCE_CODE) {
    if (opts.requery && /not\s*found/i.test(message)) {
      return {
        verdict: "FAILED",
        reason:
          `Requery: provider reports no order under our reference — ${suffix}. Read as a definite ` +
          `negative because the message corroborates it; the code alone would be ambiguous ` +
          `(the contracts page defines 04 as "Duplicate reference" and 40 as "Order not found").`,
        statusCode: code,
        order: null,
      };
    }
    if (/duplicate/i.test(message) || !opts.requery) {
      return {
        verdict: "PENDING",
        reason:
          `Reference already used at the provider, so an order exists under it — requery, do NOT ` +
          `refund and do NOT place a second order: ${suffix}`,
        statusCode: code,
        order,
      };
    }
    return {
      verdict: "INDETERMINATE",
      reason:
        `Ambiguous provider code: the contracts page defines 04 as "Duplicate reference" while the ` +
        `Get Order page shows 04 as "Order not found", and this message corroborates neither. ` +
        `Parked for a human rather than guessed, because the two readings imply opposite actions ` +
        `(requery vs refund): ${suffix}`,
      statusCode: code,
      order,
    };
  }

  return null;
}

export function classifySuregifts(
  httpStatus: number,
  envelope: SuregiftsEnvelope<SuregiftsOrder> | null,
  opts: { requery?: boolean } = {},
): SuregiftsClassification {
  const statusCode =
    typeof envelope?.statusCode === "string" && envelope.statusCode.trim()
      ? envelope.statusCode.trim()
      : null;
  const order = (envelope?.data ?? null) as SuregiftsOrder | null;
  const message = typeof envelope?.message === "string" ? envelope.message : "";

  if (httpStatus === 401 || httpStatus === 403) {
    return {
      verdict: "NO_ATTEMPT",
      reason:
        `HTTP ${httpStatus} — no order was created. Either the credential pair is wrong, or this ` +
        `deployment's egress IP is not on the provider's allowed-IP list (Developer > Allowed IPs). ` +
        `A correct key set still fails from an unlisted address.`,
      statusCode,
      order: null,
    };
  }

  const rawStatus = typeof order?.status === "string" ? order.status.trim().toUpperCase() : "";
  const mapped = rawStatus ? ORDER_STATUS_VERDICT[rawStatus] : undefined;
  const usable = (order?.vouchers ?? []).filter((v) => !!v?.code);

  if (mapped === "ISSUED" && usable.length > 0) {
    return {
      verdict: "ISSUED",
      reason: `Order ${rawStatus} with ${usable.length} voucher(s)`,
      statusCode,
      order: order ?? null,
    };
  }

  if (statusCode && statusCode !== "00") {
    const byCode = classifyBusinessCode(statusCode, message, order ?? null, opts);
    if (byCode) return byCode;
  }

  if (mapped === "ISSUED") {
    return {
      verdict: "INDETERMINATE",
      reason:
        `Order reports ${rawStatus} but carries no voucher code. Parked rather than trusted: a ` +
        `completed order with nothing in it is a contradiction, and the customer has been debited.`,
      statusCode,
      order: order ?? null,
    };
  }

  if (mapped) {
    return {
      verdict: mapped,
      reason: `Order status ${rawStatus}${message ? ` — ${message}` : ""}`,
      statusCode,
      order: order ?? null,
    };
  }

  if (httpStatus >= 500) {
    return {
      verdict: "INDETERMINATE",
      reason:
        `HTTP ${httpStatus} from the provider. This does NOT establish whether an order was ` +
        `created — requery the reference with backoff rather than refunding.`,
      statusCode,
      order: order ?? null,
    };
  }

  return {
    verdict: "INDETERMINATE",
    reason:
      `Unrecognised reply (HTTP ${httpStatus}` +
      `${statusCode ? `, statusCode ${statusCode}` : ", no statusCode"}` +
      `${rawStatus ? `, order status ${rawStatus}` : ", no order status"})` +
      `${message ? ` — ${message}` : ""}`,
    statusCode,
    order: order ?? null,
  };
}

export function redactVoucher(v: SuregiftsVoucher): Record<string, unknown> {
  return {
    value: v.value ?? null,
    serial: v.serial ?? null,
    expiryDate: v.expiryDate ?? null,
    status: v.status ?? null,
    hasCode: !!v.code,
    hasPin: !!v.pin,
  };
}

export function redactOrder(order: SuregiftsOrder | null): Record<string, unknown> | null {
  if (!order) return null;
  return {
    orderNumber: order.orderNumber ?? null,
    reference: order.reference ?? null,
    status: order.status ?? null,
    vouchers: (order.vouchers ?? []).map(redactVoucher),
  };
}

const CATALOGUE_PAGE_SIZE = 500;

const CATALOGUE_MAX_PAGES = 20;

export async function catalogue(
  opts: { countryCode?: string } = {},
): Promise<{
  products: SuregiftsProduct[];
  statusCode: string | null;
  httpStatus: number;
  truncated: boolean;
}> {
  const products: SuregiftsProduct[] = [];
  let httpStatus = 0;
  let statusCode: string | null = null;
  let truncated = false;

  for (let page = 0; page < CATALOGUE_MAX_PAGES; page++) {
    const params = new URLSearchParams({
      Limit: String(CATALOGUE_PAGE_SIZE),
      Skip: String(page * CATALOGUE_PAGE_SIZE),
    });
    if (opts.countryCode) params.set("CountryCode", opts.countryCode);

    const res = await suregiftsFetch(
      `/v2/products?${params.toString()}`,
      "GET",
      null,
      `catalogue page ${page}`,
    );
    httpStatus = res.httpStatus;
    statusCode =
      typeof res.envelope.statusCode === "string" ? res.envelope.statusCode : null;

    const data = res.envelope.data;
    if (!Array.isArray(data)) {
      break;
    }

    products.push(...(data as SuregiftsProduct[]));

    if (data.length < CATALOGUE_PAGE_SIZE) break;

    if (page === CATALOGUE_MAX_PAGES - 1) {
      truncated = true;
      console.warn(
        `[SureGifts] catalogue hit the ${CATALOGUE_MAX_PAGES}-page cap ` +
          `(${products.length} products). The list is incomplete.`,
      );
    }
  }

  return { products, statusCode, httpStatus, truncated };
}

export function isAmountAllowedForProduct(
  product: SuregiftsProduct,
  amount: number,
  expectedCurrency?: string,
): { ok: boolean; verified: boolean; reason: string } {
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, verified: true, reason: `Amount must be a positive number, got ${amount}` };
  }

  if (
    expectedCurrency &&
    typeof product.currency === "string" &&
    product.currency.trim() &&
    product.currency.trim().toUpperCase() !== expectedCurrency.trim().toUpperCase()
  ) {
    return {
      ok: false,
      verified: true,
      reason:
        `Product ${product.code ?? "?"} is priced in ${product.currency} but the order is in ` +
        `${expectedCurrency}. Refusing rather than ordering a foreign-currency voucher.`,
    };
  }

  const denominations = (product.denominations ?? []).filter(
    (d): d is number => typeof d === "number" && Number.isFinite(d),
  );
  const min = typeof product.minValue === "number" ? product.minValue : null;
  const max = typeof product.maxValue === "number" ? product.maxValue : null;

  if (denominations.includes(amount)) {
    return { ok: true, verified: true, reason: `Matches a fixed denomination (${amount})` };
  }

  const hasRange = min !== null || max !== null;
  if (hasRange) {
    const aboveMin = min === null || amount >= min;
    const belowMax = max === null || amount <= max;
    if (aboveMin && belowMax) {
      return {
        ok: true,
        verified: true,
        reason: `Within the product range (${min ?? "-∞"}–${max ?? "∞"})`,
      };
    }
    return {
      ok: false,
      verified: true,
      reason:
        `Amount ${amount} is outside the product range (${min ?? "-∞"}–${max ?? "∞"})` +
        `${denominations.length ? ` and is not one of its denominations (${denominations.join(", ")})` : ""}`,
    };
  }

  if (denominations.length) {
    return {
      ok: false,
      verified: true,
      reason: `Amount ${amount} is not one of the product's denominations (${denominations.join(", ")})`,
    };
  }

  return {
    ok: true,
    verified: false,
    reason:
      `Product ${product.code ?? "?"} declares neither denominations nor a min/max, so the amount ` +
      `could not be checked locally. Allowed through; the provider is the authority and a refusal ` +
      `arrives as statusCode 10, which refunds automatically.`,
  };
}

export async function wallets(): Promise<{
  wallets: SuregiftsWallet[];
  statusCode: string | null;
  httpStatus: number;
}> {
  const { httpStatus, envelope } = await suregiftsFetch(
    "/v2/transactions/wallets",
    "GET",
    null,
    "wallets",
  );
  const data = envelope.data;
  return {
    wallets: Array.isArray(data) ? (data as SuregiftsWallet[]) : [],
    statusCode: typeof envelope.statusCode === "string" ? envelope.statusCode : null,
    httpStatus,
  };
}

export async function createOrder(input: {
  reference: string;
  productCode: string;
  amount: number;
}): Promise<SuregiftsClassification & { httpStatus: number }> {
  const { httpStatus, envelope } = await suregiftsFetch(
    "/v2/orders",
    "POST",
    {
      reference: input.reference,
      productCode: input.productCode,
      amount: input.amount,
      quantity: 1,
    },
    `createOrder ${input.reference}`,
  );
  return {
    ...classifySuregifts(httpStatus, envelope as SuregiftsEnvelope<SuregiftsOrder>),
    httpStatus,
  };
}

export async function getOrder(
  reference: string,
): Promise<SuregiftsClassification & { httpStatus: number }> {
  const { httpStatus, envelope } = await suregiftsFetch(
    `/v2/orders/${encodeURIComponent(reference)}`,
    "GET",
    null,
    `getOrder ${reference}`,
  );
  return {
    ...classifySuregifts(httpStatus, envelope as SuregiftsEnvelope<SuregiftsOrder>, {
      requery: true,
    }),
    httpStatus,
  };
}

export async function voucherStatus(code: string): Promise<{
  status: string | null;
  value: number | null;
  expiryDate: string | null;
  statusCode: string | null;
  httpStatus: number;
}> {
  const { httpStatus, envelope } = await suregiftsFetch(
    `/v2/vouchers/status/${encodeURIComponent(code)}`,
    "GET",
    null,
    "voucherStatus",
  );
  const data = (envelope.data ?? {}) as Record<string, unknown>;
  return {
    status: typeof data.status === "string" ? data.status : null,
    value: typeof data.value === "number" ? data.value : null,
    expiryDate: typeof data.expiryDate === "string" ? data.expiryDate : null,
    statusCode: typeof envelope.statusCode === "string" ? envelope.statusCode : null,
    httpStatus,
  };
}
