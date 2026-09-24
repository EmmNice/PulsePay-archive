import { paymentConfig } from "./payment/config/PaymentConfig.js";

export const vtpassBaseUrl = () => paymentConfig.vtpass.baseUrl;
export const vtpassConfigured = () => paymentConfig.vtpass.enabled;
export const vtpassSandboxMode = () => !paymentConfig.vtpass.isLive;

const TIMEOUT_LIVE_MS = Number.parseInt(
  process.env.VTPASS_LIVE_TIMEOUT_MS ?? process.env.PAYMENT_REQUEST_TIMEOUT_MS ?? "30000",
  10,
);
const TIMEOUT_SANDBOX_MS = Number.parseInt(process.env.VTPASS_SANDBOX_TIMEOUT_MS ?? "45000", 10);

export const vtpassTimeoutMs = () => (vtpassSandboxMode() ? TIMEOUT_SANDBOX_MS : TIMEOUT_LIVE_MS);

export function isVtpassTimeout(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: string }).code === "ETIMEDOUT";
}

export class VtpassError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "VtpassError";
  }
}

export function lagosStamp(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}${get("month")}${get("day")}${hour}${get("minute")}`;
}

export const VTPASS_KIND_LETTER = {
  airtime: "A",
  data: "D",
  electricity: "E",
  cable: "C",
} as const;
export type VtpassBillKind = keyof typeof VTPASS_KIND_LETTER;

export function vtpassRequestId(kind: VtpassBillKind, txId: number, now: Date = new Date()): string {
  const id = `${lagosStamp(now)}VT${VTPASS_KIND_LETTER[kind]}${String(txId).padStart(10, "0")}`;
  if (id.length < 12 || !/^\d{12}/.test(id)) {
    throw new Error(`VTpass request_id must start with 12 digits, got "${id}"`);
  }
  return id;
}

export function isVtpassRequestId(ref: string | null | undefined): boolean {
  return !!ref && /^\d{12}VT[ADEC]\d+$/.test(ref);
}

interface VtpassEnvelope {
  code?: string;
  response_description?: string | unknown;
  requestId?: string;
  amount?: number | string;
  transaction_date?: unknown;
  purchased_code?: string;
  content?: {
    transactions?: Record<string, unknown>;
    errors?: unknown;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

async function vtpassFetch(
  path: string,
  method: "GET" | "POST",
  body: Record<string, unknown> | null,
  label: string,
): Promise<{ httpStatus: number; envelope: VtpassEnvelope; raw: string }> {
  const cfg = paymentConfig.vtpass;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), vtpassTimeoutMs());
  try {
    const res = await fetch(`${cfg.baseUrl}${path}`, {
      method,
      headers: {
        "api-key": cfg.apiKey,
        ...(method === "POST"
          ? { "secret-key": cfg.secretKey, "Content-Type": "application/json" }
          : { "public-key": cfg.publicKey }),
        Accept: "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const raw = await res.text();
    let envelope: VtpassEnvelope = {};
    try {
      envelope = raw ? (JSON.parse(raw) as VtpassEnvelope) : {};
    } catch {
      console.warn(`[VTpass] ${label}: unparseable body (HTTP ${res.status}): ${raw.slice(0, 200)}`);
    }
    return { httpStatus: res.status, envelope, raw };
  } catch (err: any) {
    if (err?.name === "AbortError") {
      const e = new VtpassError(
        `VTpass ${label} timed out after ${vtpassTimeoutMs()}ms`,
        null,
        null,
      ) as VtpassError & { code: string };
      (e as any).code = "ETIMEDOUT";
      throw e;
    }
    throw new VtpassError(`VTpass ${label} failed: ${String(err?.message ?? err)}`, null, null);
  } finally {
    clearTimeout(timer);
  }
}

export type VtpassVerdict = "DELIVERED" | "FAILED" | "NO_ATTEMPT" | "INDETERMINATE";

const NO_ATTEMPT_CODES = new Set([
  "010", "011", "012", "018", "021", "022", "023", "024", "027", "028", "034", "035", "085", "087",
]);

const FAILED_CODES = new Set(["013", "016", "017", "031", "032", "040", "091"]);

const INDETERMINATE_CODES = new Set(["001", "015", "019", "014", "030", "044", "083", "089", "099"]);

export function transactionStatusOf(envelope: unknown): string | null {
  const s = (envelope as VtpassEnvelope)?.content?.transactions?.["status"];
  return typeof s === "string" ? s.trim().toLowerCase() : null;
}

export function vtpassCodeOf(envelope: unknown): string | null {
  const c = (envelope as VtpassEnvelope)?.code;
  return typeof c === "string" ? c.trim() : typeof c === "number" ? String(c) : null;
}

export function classifyVtpass(input: {
  httpStatus?: number | null;
  envelope?: unknown;
}): { verdict: VtpassVerdict; code: string | null; status: string | null; reason: string } {
  const code = vtpassCodeOf(input.envelope);
  const status = transactionStatusOf(input.envelope);

  if (code === "000") {
    if (status === "delivered") return { verdict: "DELIVERED", code, status, reason: "delivered" };
    if (status === "pending" || status === "initiated") {
      return { verdict: "INDETERMINATE", code, status, reason: `code 000 but status "${status}"` };
    }
    if (status === "failed" || status === "reversed") {
      return { verdict: "FAILED", code, status, reason: `code 000 with status "${status}"` };
    }
    return {
      verdict: "INDETERMINATE",
      code,
      status,
      reason: `code 000 with unrecognised status "${status ?? "none"}"`,
    };
  }

  if (code && NO_ATTEMPT_CODES.has(code)) {
    return { verdict: "NO_ATTEMPT", code, status, reason: `code ${code} — request rejected, nothing vended` };
  }
  if (code && FAILED_CODES.has(code)) {
    return { verdict: "FAILED", code, status, reason: `code ${code} — provider states failure` };
  }
  if (code && INDETERMINATE_CODES.has(code)) {
    return { verdict: "INDETERMINATE", code, status, reason: `code ${code} — outcome unknown, requery` };
  }

  if (!code && (input.httpStatus === 401 || input.httpStatus === 403)) {
    return { verdict: "NO_ATTEMPT", code, status, reason: `HTTP ${input.httpStatus} — not authorised` };
  }
  return {
    verdict: "INDETERMINATE",
    code,
    status,
    reason: `unrecognised reply (HTTP ${input.httpStatus ?? "?"}, code ${code ?? "none"})`,
  };
}

export interface VtpassCost {
  faceValue: number;
  commission: number;
  totalCharged: number;
  rate: string | null;
}

export function costOf(envelope: unknown): VtpassCost | null {
  const t = (envelope as VtpassEnvelope)?.content?.transactions;
  if (!t) return null;
  const num = (v: unknown): number | null => {
    const n = typeof v === "number" ? v : Number.parseFloat(String(v ?? ""));
    return Number.isFinite(n) ? n : null;
  };
  const faceValue = num(t["amount"]);
  const totalCharged = num(t["total_amount"]);
  if (totalCharged === null) return null;
  const commission = num(t["commission"]) ?? 0;
  const details = t["commission_details"] as Record<string, unknown> | undefined;
  const rate = typeof details?.["rate"] === "string" ? (details["rate"] as string) : null;
  return { faceValue: faceValue ?? 0, commission, totalCharged, rate };
}

export interface VtpassPayInput {
  requestId: string;
  serviceID: string;
  amount?: number;
  phone: string;
  billersCode?: string;
  variationCode?: string;
  subscriptionType?: "change" | "renew";
  quantity?: number;
}

export interface VtpassReply {
  httpStatus: number;
  envelope: unknown;
  verdict: VtpassVerdict;
  code: string | null;
  status: string | null;
  reason: string;
  cost: VtpassCost | null;
}

function toReply(httpStatus: number, envelope: unknown): VtpassReply {
  const c = classifyVtpass({ httpStatus, envelope });
  return { httpStatus, envelope, ...c, cost: costOf(envelope) };
}

export async function pay(input: VtpassPayInput): Promise<VtpassReply> {
  const body: Record<string, unknown> = {
    request_id: input.requestId,
    serviceID: input.serviceID,
    phone: input.phone,
  };
  if (input.billersCode) body.billersCode = input.billersCode;
  if (input.variationCode) body.variation_code = input.variationCode;
  if (input.subscriptionType) body.subscription_type = input.subscriptionType;
  if (typeof input.quantity === "number") body.quantity = input.quantity;
  if (typeof input.amount === "number") body.amount = input.amount;

  const { httpStatus, envelope } = await vtpassFetch("/api/pay", "POST", body, `pay ${input.serviceID}`);
  return toReply(httpStatus, envelope);
}

export async function merchantVerify(input: {
  serviceID: string;
  billersCode: string;
  type?: string;
}): Promise<VtpassReply> {
  const body: Record<string, unknown> = {
    serviceID: input.serviceID,
    billersCode: input.billersCode,
  };
  if (input.type) body.type = input.type;
  const { httpStatus, envelope } = await vtpassFetch(
    "/api/merchant-verify",
    "POST",
    body,
    `merchant-verify ${input.serviceID}`,
  );
  return toReply(httpStatus, envelope);
}

export function purchasedTokenOf(envelope: unknown): string | null {
  const e = envelope as VtpassEnvelope | null;
  const raw =
    e?.purchased_code ??
    (e?.content?.transactions as Record<string, unknown> | undefined)?.["purchased_code"];
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return null;
  return s.replace(/^token\s*:\s*/i, "").trim() || null;
}

export async function requery(requestId: string): Promise<VtpassReply> {
  const { httpStatus, envelope } = await vtpassFetch(
    "/api/requery",
    "POST",
    { request_id: requestId },
    "requery",
  );
  return toReply(httpStatus, envelope);
}

export interface VtpassVariation {
  variation_code: string;
  name: string;
  variation_amount: string;
  fixedPrice: string;
}

export async function serviceVariations(serviceID: string): Promise<VtpassVariation[]> {
  const { envelope } = await vtpassFetch(
    `/api/service-variations?serviceID=${encodeURIComponent(serviceID)}`,
    "GET",
    null,
    `variations ${serviceID}`,
  );
  const content = (envelope as VtpassEnvelope)?.content as Record<string, unknown> | undefined;
  const list = (content?.["variations"] ?? content?.["varations"]) as unknown;
  return Array.isArray(list) ? (list as VtpassVariation[]) : [];
}

export async function walletBalance(): Promise<number | null> {
  const { envelope } = await vtpassFetch("/api/balance", "GET", null, "balance");
  const contents = (envelope as VtpassEnvelope)?.["contents"] as Record<string, unknown> | undefined;
  const raw =
    contents?.["balance"] ??
    ((envelope as VtpassEnvelope)?.content as Record<string, unknown> | undefined)?.["balance"] ??
    (envelope as VtpassEnvelope)?.["balance"];
  const n = typeof raw === "number" ? raw : Number.parseFloat(String(raw ?? ""));
  return Number.isFinite(n) ? n : null;
}
