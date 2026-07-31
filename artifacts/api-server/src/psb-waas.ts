/**
 * 9PSB WAAS (Wallet as a Service) raw client — wallet/banking functions only.
 *
 * SCOPE: Per explicit product confirmation, 9PSB Virtual Accounts are a
 * SEPARATE service from WAAS. This client does NOT open or manage customer
 * virtual accounts — that stays on Monnify until 9PSB's dedicated VA
 * solution is integrated. This client only covers:
 *   - Bank list
 *   - Other-bank account name enquiry
 *   - Wallet-to-other-bank transfer (disbursement)
 *   - Transaction status query (TSQ / requery)
 *
 * Source: 9PSB WAAS API Documentation v3 (Dec 2024), confidential internal doc.
 */

const PSB_BASE_URL = process.env.PSB_BASE_URL || "http://102.216.128.75:9090";
const PSB_WAAS_USERNAME = process.env.PSB_WAAS_USERNAME;
const PSB_WAAS_PASSWORD = process.env.PSB_WAAS_PASSWORD;
const PSB_WAAS_CLIENT_ID = process.env.PSB_WAAS_CLIENT_ID;
const PSB_WAAS_CLIENT_SECRET = process.env.PSB_WAAS_CLIENT_SECRET;

export const psbWaasEnabled = !!(PSB_WAAS_USERNAME && PSB_WAAS_PASSWORD && PSB_WAAS_CLIENT_ID && PSB_WAAS_CLIENT_SECRET);

let cachedToken: { token: string; expiresAt: number } | null = null;

async function getToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;
  if (!psbWaasEnabled) throw new Error("9PSB WAAS credentials not configured");

  const res = await fetch(`${PSB_BASE_URL}/waas/api/v1/authenticate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: PSB_WAAS_USERNAME,
      password: PSB_WAAS_PASSWORD,
      clientId: PSB_WAAS_CLIENT_ID,
      clientSecret: PSB_WAAS_CLIENT_SECRET,
    }),
  });

  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`9PSB WAAS auth non-JSON: ${text.slice(0, 300)}`); }

  if (!res.ok) throw new Error(`9PSB WAAS auth failed: ${res.status} ${text.slice(0, 300)}`);

  const token = data.accessToken;
  const expiresIn = Number(data.expiresIn) || 3600;
  if (!token) throw new Error(`9PSB WAAS: no accessToken in response: ${text.slice(0, 300)}`);

  cachedToken = { token, expiresAt: Date.now() + expiresIn * 1000 - 60_000 };
  return token;
}

async function waasRequest<T = any>(method: string, path: string, body?: object): Promise<T> {
  const token = await getToken();
  const res = await fetch(`${PSB_BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`9PSB WAAS non-JSON: ${method} ${path} → ${text.slice(0, 300)}`); }

  // 9PSB generic response shape: {message, status, statusCode, data}
  if (!res.ok || (data.status && data.status !== "SUCCESS" && data.status !== "PENDING")) {
    throw new Error(data.message || `9PSB WAAS ${method} ${path} failed: ${res.status}`);
  }

  return data;
}

// ── Bank List (Section 14: GET_BANKS) — CONFIRMED endpoint ────────────────────
export interface Psb9Bank {
  name: string;
  code: string;
}

let banksCache: { data: Psb9Bank[]; expiresAt: number } | null = null;
const BANKS_CACHE_TTL = 24 * 60 * 60 * 1000;

export async function getBanks(forceRefresh = false): Promise<Psb9Bank[]> {
  if (!forceRefresh && banksCache && Date.now() < banksCache.expiresAt) return banksCache.data;
  const res = await waasRequest("GET", "/waas/api/v1/get_banks");
  const raw = res.data;
  const list: any[] = Array.isArray(raw) ? raw : (Array.isArray(raw?.banks) ? raw.banks : []);
  const banks: Psb9Bank[] = list
    .map((b: any) => ({ name: b.name ?? b.bankName, code: b.code ?? b.bankCode }))
    .filter((b) => b.name && b.code);
  banksCache = { data: banks, expiresAt: Date.now() + BANKS_CACHE_TTL };
  return banks;
}

// ── Other Bank Account Enquiry (Section 11) — request/response inner shape ────
// NOT explicitly spelled out in the doc beyond "customer: JSON Object of
// account information" (doc says "see Postman collection"). Best-effort shape
// below, inferred from the doc's other account-object conventions.
// VERIFY AGAINST SANDBOX BEFORE RELYING ON THIS IN PRODUCTION ROUTES.
export interface OtherBankAccountResult {
  accountName: string;
  accountNumber: string;
  bankCode: string;
}

export async function verifyOtherBankAccount(accountNumber: string, bankCode: string): Promise<OtherBankAccountResult> {
  const res = await waasRequest("POST", "/waas/api/v1/other_banks_enquiry", {
    customer: { account: { number: accountNumber, bank: bankCode } },
  });
  const d = res.data ?? {};
  return {
    accountName: d.accountName ?? d.name ?? d.account?.name ?? "",
    accountNumber: d.accountNumber ?? accountNumber,
    bankCode: d.bankCode ?? bankCode,
  };
}

// ── Wallet To Other Bank (Section 10) — the actual disbursement call ─────────
// Same caveat as above: "transaction/order/customer/merchant" inner shapes are
// NOT fully spelled out in the doc (references Postman collection we don't
// have). Best-effort shape below. DO NOT call in production until confirmed
// against sandbox with a real test transfer.
export interface WalletToOtherBankParams {
  reference: string;
  amount: number;
  narration: string;
  destinationAccountNumber: string;
  destinationBankCode: string;
  destinationAccountName?: string;
  sourceAccountNumber: string; // PulsePay's own 9PSB WAAS float/operational wallet
}

export interface WalletToOtherBankResult {
  responseCode: string;   // see WAAS response-code table, e.g. "00" = approved
  message: string;
  status: string;
  raw: any;
}

export async function walletToOtherBank(p: WalletToOtherBankParams): Promise<WalletToOtherBankResult> {
  const res = await waasRequest("POST", "/waas/api/v1/wallet_other_banks", {
    transaction: { reference: p.reference },
    order: { amount: p.amount, currency: "NGN" },
    customer: {
      account: {
        number: p.destinationAccountNumber,
        bank: p.destinationBankCode,
        name: p.destinationAccountName,
      },
    },
    merchant: { account: p.sourceAccountNumber },
    transactionType: "OTHER_BANKS",
    narration: p.narration,
  });
  return {
    responseCode: res.responseCode ?? res.data?.responseCode ?? "",
    message: res.message ?? "",
    status: res.status ?? "",
    raw: res,
  };
}

// ── Transaction Status Query / TSQ (Section 8) — CONFIRMED endpoint ───────────
export interface TsqParams {
  transactionId: string;
  amount: number;
  transactionType: string; // e.g. "OTHER_BANKS"
  transactionDate: string;
  accountNo: string;
}

export async function walletRequery(p: TsqParams): Promise<{ status: string; message: string; raw: any }> {
  const res = await waasRequest("POST", "/waas/api/v1/wallet_requery", {
    transactionId: p.transactionId,
    amount: p.amount,
    transactionType: p.transactionType,
    transactionDate: p.transactionDate,
    accountNo: p.accountNo,
  });
  return { status: res.status ?? "", message: res.message ?? "", raw: res };
}

/** Lightweight auth-only health check — safe to call anytime. */
export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  try {
    await getToken();
    return { ok: true, message: "9PSB WAAS authentication succeeded" };
  } catch (e: any) {
    return { ok: false, message: e.message };
  }
}
