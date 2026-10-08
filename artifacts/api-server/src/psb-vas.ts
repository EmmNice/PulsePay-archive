import { lazyProviderBaseUrl, looksLikeSandboxUrl } from "./env";
import { configuredPsbReferenceEra, psbReferenceEraIssue } from "./psb-reference-era.js";

const psbVasBaseUrl = lazyProviderBaseUrl(
  "PSB_VAS_BASE_URL",
  () => process.env.PSB_VAS_BASE_URL || process.env.PSB_BASE_URL,
  "http://102.216.128.75:9090",
);
const PSB_VAS_API_KEY = process.env.PSB_VAS_API_KEY;
const PSB_VAS_SECRET_KEY = process.env.PSB_VAS_SECRET_KEY;
function normalizeAccountNumber(raw: string | undefined): string | undefined {
  const v = (raw ?? "").trim();
  return v === "" ? undefined : v;
}

const PSB_VAS_DEBIT_ACCOUNT =
  normalizeAccountNumber(process.env.PSB_VAS_DEBIT_ACCOUNT) ??
  normalizeAccountNumber(process.env.PSB_WAAS_DEBIT_ACCOUNT);

export const psbVasRecoveryEnabled = !!(PSB_VAS_API_KEY && PSB_VAS_SECRET_KEY);
export const psbVasReferenceEra = configuredPsbReferenceEra();
export const psbVasReferenceEraIssue = psbReferenceEraIssue(process.env.PSB_VAS_REFERENCE_ERA);
/** New vends require credentials plus an era; recovery requires only credentials. */
export const psbVasEnabled = !!(psbVasRecoveryEnabled && psbVasReferenceEra);

export const psbVasDebitAccountIssue: string | null = (() => {
  const raw = process.env.PSB_VAS_DEBIT_ACCOUNT ?? process.env.PSB_WAAS_DEBIT_ACCOUNT;
  if (raw === undefined || raw.trim() === "") return null;
  const trimmed = raw.trim();
  if (raw !== trimmed) {
    return "value has surrounding whitespace — it is being trimmed, but fix the variable";
  }
  if (!/^\d+$/.test(trimmed)) {
    return "value contains non-digit characters; a 9PSB account number is digits only";
  }
  if (trimmed.length < 8 || trimmed.length > 10) {
    return `value is ${trimmed.length} digits; 9PSB account numbers are typically 8-10 — verify with 9PSB`;
  }
  return null;
})();

export const psbVasDebitAccountConfigured = !!PSB_VAS_DEBIT_ACCOUNT;

export function toPsbNetworkName(network: string): string {
  const n = network.trim().toUpperCase();
  if (n === "T2" || n === "9MOBILE") return "9MOBILE";
  return n;
}

let cachedToken: { token: string; expiresAt: number } | null = null;

const TOKEN_SAFETY_MARGIN_MS = 60_000;
const TOKEN_FALLBACK_TTL_MS = 30 * 60_000;
const EXPIRES_IN_SECONDS_CEILING = 86_400;

function jwtExpiryMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const exp = Number(payload?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch {
    return null;
  }
}

const VAS_TIMEOUT_PRODUCTION_MS = parseInt(process.env.PAYMENT_REQUEST_TIMEOUT_MS ?? "30000", 10);
const VAS_TIMEOUT_SANDBOX_MS = parseInt(process.env.PSB_VAS_SANDBOX_TIMEOUT_MS ?? "12000", 10);

const VAS_VEND_TIMEOUT_SANDBOX_MS = parseInt(
  process.env.PSB_VAS_SANDBOX_VEND_TIMEOUT_MS ?? "60000",
  10,
);

const VEND_PATHS = [
  "/vas/api/v1/topup/airtime",
  "/vas/api/v1/topup/data",
  "/vas/api/v1/billspayment/pay",
] as const;

export function isVendPath(path: string): boolean {
  const pathname = String(path ?? "").split("?")[0];
  return (VEND_PATHS as readonly string[]).includes(pathname);
}

export function vasTimeoutMs(path?: string): number {
  if (!looksLikeSandboxUrl(psbVasBaseUrl())) return VAS_TIMEOUT_PRODUCTION_MS;
  return path && isVendPath(path) ? VAS_VEND_TIMEOUT_SANDBOX_MS : VAS_TIMEOUT_SANDBOX_MS;
}

export function isVasTimeout(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: string }).code === "ETIMEDOUT";
}

export function vasSandboxMode(): boolean {
  return looksLikeSandboxUrl(psbVasBaseUrl());
}

/** The effective endpoint without path, credentials, query parameters, or secrets. */
export function psbVasEndpointReport(): {
  protocol: string | null;
  host: string | null;
  sandboxLike: boolean;
} {
  const effective = psbVasBaseUrl();
  try {
    const parsed = new URL(effective);
    return {
      protocol: parsed.protocol,
      host: parsed.host,
      sandboxLike: looksLikeSandboxUrl(effective),
    };
  } catch {
    return { protocol: null, host: null, sandboxLike: looksLikeSandboxUrl(effective) };
  }
}

async function vasFetchText(
  url: string,
  init: RequestInit,
  label: string,
  path?: string,
): Promise<{ status: number; text: string }> {
  const timeoutMs = vasTimeoutMs(path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    return { status: res.status, text };
  } catch (err: any) {
    if (err?.name === "AbortError" || /aborted/i.test(String(err?.message ?? ""))) {
      const timeout: any = new Error(
        `9PSB VAS timeout: ${label} did not respond within ${timeoutMs}ms`,
      );
      timeout.code = "ETIMEDOUT";
      console.error(`[9PSB VAS] TIMEOUT: ${label} after ${timeoutMs}ms`);
      throw timeout;
    }
    const code = String(err?.cause?.code ?? err?.code ?? "");
    if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/.test(code)) {
      const netErr: any = new Error(`9PSB VAS unreachable: ${label} (${code})`);
      netErr.code = "ETIMEDOUT";
      console.error(`[9PSB VAS] UNREACHABLE: ${label} (${code})`);
      throw netErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

let inFlightAuth: Promise<string> | null = null;

async function getToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;
  if (!psbVasRecoveryEnabled) throw new Error("9PSB VAS credentials not configured");
  if (inFlightAuth) return inFlightAuth;

  inFlightAuth = authenticate().finally(() => {
    inFlightAuth = null;
  });
  return inFlightAuth;
}

async function authenticate(): Promise<string> {
  const { status, text } = await vasFetchText(
    `${psbVasBaseUrl()}/identity/api/v1/authenticate`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: PSB_VAS_API_KEY, password: PSB_VAS_SECRET_KEY }),
    },
    "POST /identity/api/v1/authenticate",
  );
  const res = { ok: status >= 200 && status < 300, status };
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`9PSB VAS auth non-JSON: ${text.slice(0, 300)}`); }

  if (!res.ok) throw new Error(`9PSB VAS auth failed: ${res.status} ${text.slice(0, 300)}`);

  const token = data?.data?.accessToken;
  if (!token) throw new Error(`9PSB VAS: no accessToken in response: ${text.slice(0, 300)}`);

  let expiresAtMs = jwtExpiryMs(token);
  if (expiresAtMs === null) {
    const raw = Number(data?.data?.expiresIn);
    if (Number.isFinite(raw) && raw > 0) {
      expiresAtMs = Date.now() + (raw > EXPIRES_IN_SECONDS_CEILING ? raw : raw * 1000);
    } else {
      expiresAtMs = Date.now() + TOKEN_FALLBACK_TTL_MS;
    }
  }

  cachedToken = {
    token,
    expiresAt: Math.max(Date.now() + 30_000, expiresAtMs - TOKEN_SAFETY_MARGIN_MS),
  };
  return token;
}

async function vasRequest<T = any>(method: string, path: string, body?: object, retried = false): Promise<T> {
  const token = await getToken();
  const { status, text } = await vasFetchText(
    `${psbVasBaseUrl()}${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    `${method} ${path}`,
    path,
  );
  const res = { ok: status >= 200 && status < 300, status };

  if (res.status === 401 && !retried) {
    cachedToken = null;
    return vasRequest<T>(method, path, body, true);
  }

  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`9PSB VAS non-JSON: ${method} ${path} → ${text.slice(0, 300)}`); }

  if (!res.ok || (data.responseCode && data.responseCode !== "200" && data.responseCode !== "202")) {
    const err: any = new Error(
      data.message || `9PSB VAS ${method} ${path} failed (responseCode ${data.responseCode ?? res.status})`,
    );
    err.providerResponseCode = data.responseCode ? String(data.responseCode) : String(res.status);
    err.providerStatus = data.status ? String(data.status) : undefined;
    throw err;
  }

  return data;
}

const DEFINITIVE_FAILURE_CODES = new Set(["300", "400", "401", "403", "404"]);

export function isVasDefinitiveFailure(err: unknown): boolean {
  const code = (err as { providerResponseCode?: string } | null)?.providerResponseCode;
  return typeof code === "string" && DEFINITIVE_FAILURE_CODES.has(code);
}

const PROVIDER_FAULT_CODES = new Set(["401", "403"]);

export function isVasProviderFault(err: unknown): boolean {
  const code = (err as { providerResponseCode?: string } | null)?.providerResponseCode;
  return typeof code === "string" && PROVIDER_FAULT_CODES.has(code);
}

export function isVasMalformedRequest(err: unknown): boolean {
  const e = err as { providerResponseCode?: string; message?: string } | null;
  if (e?.providerResponseCode !== "400") return false;
  const message = String(e?.message ?? "");
  return /\bis required\b|required parameters?\b|missing (?:required )?(?:parameters?|fields?)/i.test(
    message,
  );
}

export function vasResponseCode(err: unknown): string | null {
  return (err as { providerResponseCode?: string } | null)?.providerResponseCode ?? null;
}

export async function getPhoneNetwork(phone: string): Promise<string> {
  const res = await vasRequest("GET", `/vas/api/v1/topup/network?phone=${encodeURIComponent(phone)}`);
  return res?.data?.network || "";
}

export interface AirtimePurchaseParams {
  phoneNumber: string;
  network: string;
  amount: number;
  debitAccount?: string;
  transactionReference: string;
}
export interface AirtimePurchaseResult {
  status: string;
  message: string;
  raw: any;
}
export async function purchaseAirtime(p: AirtimePurchaseParams): Promise<AirtimePurchaseResult> {
  const debitAccount = p.debitAccount || PSB_VAS_DEBIT_ACCOUNT;
  if (!debitAccount) throw new Error("9PSB VAS: no debit account configured (PSB_VAS_DEBIT_ACCOUNT)");
  const res = await vasRequest("POST", "/vas/api/v1/topup/airtime", {
    phoneNumber: p.phoneNumber,
    network: toPsbNetworkName(p.network),
    amount: String(p.amount),
    debitAccount,
    transactionReference: p.transactionReference,
  });
  return { status: res.status ?? "", message: res.message ?? "", raw: res };
}

export interface DataPlan {
  productId: string;
  amount: string;
  dataBundle: string;
  validity: string;
}
export async function getDataPlans(phone: string): Promise<DataPlan[]> {
  const res = await vasRequest("GET", `/vas/api/v1/topup/dataPlans?phone=${encodeURIComponent(phone)}`);
  const list: any[] = Array.isArray(res?.data) ? res.data : [];
  return list.map((d) => ({ productId: d.productId, amount: d.amount, dataBundle: d.dataBundle, validity: d.validity }));
}

export interface DataPurchaseParams {
  phoneNumber: string;
  network: string;
  productId: string;
  amount: number;
  debitAccount?: string;
  transactionReference: string;
}
export async function purchaseData(p: DataPurchaseParams): Promise<AirtimePurchaseResult> {
  const debitAccount = p.debitAccount || PSB_VAS_DEBIT_ACCOUNT;
  if (!debitAccount) throw new Error("9PSB VAS: no debit account configured (PSB_VAS_DEBIT_ACCOUNT)");
  const res = await vasRequest("POST", "/vas/api/v1/topup/data", {
    phoneNumber: p.phoneNumber,
    network: toPsbNetworkName(p.network),
    productId: p.productId,
    amount: String(p.amount),
    debitAccount,
    transactionReference: p.transactionReference,
  });
  return { status: res.status ?? "", message: res.message ?? "", raw: res };
}

export async function getTopupStatus(transReference: string): Promise<{ status: string; description: string }> {
  const res = await vasRequest("GET", `/vas/api/v1/topup/status?transReference=${encodeURIComponent(transReference)}`);
  return { status: res?.data?.transactionStatus || "", description: res?.data?.description || "" };
}

export interface PsbCategory { id: string; name: string; }
export async function getCategories(): Promise<PsbCategory[]> {
  const res = await vasRequest("GET", "/vas/api/v1/billspayment/categories");
  return (res?.data || []).map((c: any) => ({ id: c.id, name: c.name }));
}

export interface PsbBiller { id: string; name: string; }
export async function getCategoryBillers(categoryId: string): Promise<PsbBiller[]> {
  const res = await vasRequest("GET", `/vas/api/v1/billspayment/billers/${encodeURIComponent(categoryId)}`);
  return (res?.data || []).map((b: any) => ({ id: b.id, name: b.name }));
}

export interface PsbBillerItem { itemId: string; itemName: string; amount?: string; }
export interface PsbBillerField {
  fieldName: string;
  fieldDescription: string;
  validation: "Y" | "N";
  isSelectData?: "Y" | "N";
  items?: PsbBillerItem[];
}
export async function getBillerFields(billerId: string): Promise<PsbBillerField[]> {
  const res = await vasRequest("GET", `/vas/api/v1/billspayment/fields/${encodeURIComponent(billerId)}`);
  return res?.data || [];
}

export interface ValidateBillerParams {
  billerId: string;
  customerId: string;
  itemId?: string;
  amount?: number;
  firstname?: string;
  lastname?: string;
}
export interface ValidateBillerResult {
  customerName: string;
  otherField: string;
  amount?: string;
  raw: any;
}
export async function validateBillerInputs(p: ValidateBillerParams): Promise<ValidateBillerResult> {
  const res = await vasRequest("POST", "/vas/api/v1/billspayment/validate", {
    billerId: p.billerId,
    customerId: p.customerId,
    itemId: p.itemId,
    amount: p.amount !== undefined ? String(p.amount) : undefined,
    firstname: p.firstname,
    lastname: p.lastname,
  });
  return {
    customerName: res?.data?.customerName || "",
    otherField: res?.data?.otherField || "",
    amount: res?.data?.amount != null ? String(res.data.amount) : undefined,
    raw: res,
  };
}

export interface InitiateBillsPaymentParams {
  customerId: string;
  billerId: string;
  itemId: string;
  customerPhone: string;
  customerName: string;
  otherField: string;
  amount: number;
  debitAccount?: string;
  transactionReference: string;
}
export interface InitiateBillsPaymentResult {
  status: string;
  message: string;
  isToken: boolean;
  token?: string;
  otherField?: string;
  raw: any;
}
export async function initiateBillsPayment(p: InitiateBillsPaymentParams): Promise<InitiateBillsPaymentResult> {
  const debitAccount = p.debitAccount || PSB_VAS_DEBIT_ACCOUNT;
  if (!debitAccount) throw new Error("9PSB VAS: no debit account configured (PSB_VAS_DEBIT_ACCOUNT)");
  const res = await vasRequest("POST", "/vas/api/v1/billspayment/pay", {
    customerId: p.customerId,
    billerId: p.billerId,
    itemId: p.itemId,
    customerPhone: p.customerPhone,
    customerName: p.customerName,
    otherField: p.otherField,
    amount: String(p.amount),
    debitAccount,
    transactionReference: p.transactionReference,
  });
  return {
    status: res.status ?? "",
    message: res.message ?? "",
    isToken: !!res?.data?.isToken,
    token: res?.data?.token,
    otherField: res?.data?.otherField,
    raw: res,
  };
}

export async function getBillsPaymentStatus(transReference: string): Promise<{ status: string; description: string }> {
  const res = await vasRequest("GET", `/vas/api/v1/billspayment/status?transReference=${encodeURIComponent(transReference)}`);
  return { status: res?.data?.transactionStatus || "", description: res?.data?.description || "" };
}

export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  try {
    await getToken();
    return { ok: true, message: "9PSB VAS authentication succeeded" };
  } catch (e: any) {
    return { ok: false, message: e.message };
  }
}
