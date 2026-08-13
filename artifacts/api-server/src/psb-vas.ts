/**
 * 9PSB VAS (Value Added Services) raw client — bill payments & topup.
 *
 * SCOPE: Airtime/data topup for MTN, AIRTEL, GLO & 9MOBILE, plus bills
 * payment (electricity, cable TV, betting, etc.) via the category → biller →
 * fields → validate → pay flow.
 *
 * IMPORTANT: This is a SEPARATE credential set from psb-waas.ts. VAS auth
 * uses an API key + Secret key pair against /identity/api/v1/authenticate
 * (NOT the WAAS clientId/clientSecret + /waas/api/v1/authenticate flow).
 *
 * Source: 9PSB VAS API Documentation (provided PDF, "VAS API DOCUMENTATION
 * updated"), confidential internal doc.
 */

const PSB_VAS_BASE_URL = process.env.PSB_VAS_BASE_URL || process.env.PSB_BASE_URL || "http://102.216.128.75:9090";
const PSB_VAS_API_KEY = process.env.PSB_VAS_API_KEY;
const PSB_VAS_SECRET_KEY = process.env.PSB_VAS_SECRET_KEY;
// The 9PSB account to debit for topup/bills. Falls back to the shared WAAS
// operational account if a dedicated VAS debit account isn't configured.
const PSB_VAS_DEBIT_ACCOUNT = process.env.PSB_VAS_DEBIT_ACCOUNT || process.env.PSB_WAAS_DEBIT_ACCOUNT;

export const psbVasEnabled = !!(PSB_VAS_API_KEY && PSB_VAS_SECRET_KEY);

/**
 * Whether a debit account is configured for VAS vending.
 *
 * Separate from `psbVasEnabled` on purpose: the API keys can authenticate
 * successfully while this is missing, in which case airtime, data, electricity
 * and cable ALL throw at vend time. Exposed so diagnostics can distinguish
 * "VAS credentials are wrong" from "VAS has no account to debit" without
 * attempting a real, money-spending purchase.
 */
export const psbVasDebitAccountConfigured = !!PSB_VAS_DEBIT_ACCOUNT;

// 9PSB's doc still refers to "9MOBILE"; PulsePay's UI rebrands this to "T2".
// Callers should pass whichever network the user selected in PulsePay's own
// naming (T2 or 9MOBILE), and this map normalizes it for the API call.
export function toPsbNetworkName(network: string): string {
  const n = network.trim().toUpperCase();
  if (n === "T2" || n === "9MOBILE") return "9MOBILE";
  return n; // MTN, AIRTEL, GLO pass through unchanged
}

let cachedToken: { token: string; expiresAt: number } | null = null;

async function getToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;
  if (!psbVasEnabled) throw new Error("9PSB VAS credentials not configured");

  const res = await fetch(`${PSB_VAS_BASE_URL}/identity/api/v1/authenticate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: PSB_VAS_API_KEY, password: PSB_VAS_SECRET_KEY }),
  });

  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`9PSB VAS auth non-JSON: ${text.slice(0, 300)}`); }

  if (!res.ok) throw new Error(`9PSB VAS auth failed: ${res.status} ${text.slice(0, 300)}`);

  const token = data?.data?.accessToken;
  const expiresIn = Number(data?.data?.expiresIn) || 3600;
  if (!token) throw new Error(`9PSB VAS: no accessToken in response: ${text.slice(0, 300)}`);

  cachedToken = { token, expiresAt: Date.now() + expiresIn * 1000 - 60_000 };
  return token;
}

async function vasRequest<T = any>(method: string, path: string, body?: object): Promise<T> {
  const token = await getToken();
  const res = await fetch(`${PSB_VAS_BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`9PSB VAS non-JSON: ${method} ${path} → ${text.slice(0, 300)}`); }

  // Doc's generic response shape: {status, responseCode, message, data}
  if (!res.ok || (data.responseCode && data.responseCode !== "200" && data.responseCode !== "202")) {
    throw new Error(data.message || `9PSB VAS ${method} ${path} failed: ${res.status}`);
  }

  return data;
}

// ── TOPUP (airtime & data) ────────────────────────────────────────────────────

export async function getPhoneNetwork(phone: string): Promise<string> {
  const res = await vasRequest("GET", `/vas/api/v1/topup/network?phone=${encodeURIComponent(phone)}`);
  return res?.data?.network || "";
}

export interface AirtimePurchaseParams {
  phoneNumber: string;
  network: string; // MTN | AIRTEL | GLO | 9MOBILE
  amount: number;
  debitAccount?: string;
  transactionReference: string; // max 18 chars per doc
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

// ── BILLS PAYMENT (electricity, cable, betting, etc.) ─────────────────────────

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

export interface PsbBillerItem { itemId: string; itemName: string; amount: string; }
export interface PsbBillerField {
  fieldName: string;
  fieldDescription: string;
  validation: "Y" | "N";
  isSelectData: "Y" | "N";
  items: PsbBillerItem[];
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

/** Lightweight auth-only health check — safe to call anytime. */
export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  try {
    await getToken();
    return { ok: true, message: "9PSB VAS authentication succeeded" };
  } catch (e: any) {
    return { ok: false, message: e.message };
  }
}
