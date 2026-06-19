/**
 * Monnify API client — virtual accounts, BVN verification, bank transfers.
 * Gracefully degrades when MONNIFY_API_KEY / MONNIFY_SECRET_KEY are not set.
 */

const MONNIFY_API_KEY = process.env.MONNIFY_API_KEY;
const MONNIFY_SECRET_KEY = process.env.MONNIFY_SECRET_KEY;
export const MONNIFY_CONTRACT_CODE = process.env.MONNIFY_CONTRACT_CODE || "";
const MONNIFY_BASE_URL = process.env.MONNIFY_BASE_URL ||
  (MONNIFY_API_KEY && MONNIFY_SECRET_KEY && MONNIFY_CONTRACT_CODE
    ? "https://api.monnify.com"
    : "https://sandbox.monnify.com");

export const monnifyEnabled = !!(MONNIFY_API_KEY && MONNIFY_SECRET_KEY && MONNIFY_CONTRACT_CODE);

if (!monnifyEnabled) {
  console.warn("[Monnify] MONNIFY_API_KEY / MONNIFY_SECRET_KEY / MONNIFY_CONTRACT_CODE not set — running in dev mode (no live API calls).");
}

let cachedToken: { token: string; expiresAt: number } | null = null;

async function getToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;
  if (!MONNIFY_API_KEY || !MONNIFY_SECRET_KEY) throw new Error("Monnify credentials not configured");

  const credentials = Buffer.from(`${MONNIFY_API_KEY}:${MONNIFY_SECRET_KEY}`).toString("base64");
  const res = await fetch(`${MONNIFY_BASE_URL}/api/v1/auth/login`, {
    method: "POST",
    headers: { Authorization: `Basic ${credentials}`, "Content-Type": "application/json" },
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Monnify auth failed: ${res.status} ${text}`);
  }

  const data = await res.json();
  const token = data.responseBody?.accessToken;
  const expiresIn = data.responseBody?.expiresIn ?? 3600;

  if (!token) throw new Error("Monnify: no accessToken in response");

  cachedToken = { token, expiresAt: Date.now() + expiresIn * 1000 - 60_000 };
  return token;
}

async function monnifyRequest<T = any>(method: string, path: string, body?: object): Promise<T> {
  const token = await getToken();
  const res = await fetch(`${MONNIFY_BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`Monnify non-JSON: ${text.slice(0, 200)}`); }

  if (!res.ok || data.requestSuccessful === false) {
    throw new Error(data.responseMessage || `Monnify ${method} ${path} failed: ${res.status}`);
  }

  return data.responseBody ?? data;
}

// ── Virtual Accounts ────────────────────────────────────────────────────────

export interface MonnifyVirtualAccount {
  accountReference: string;
  accountName: string;
  currencyCode: string;
  contractCode: string;
  customerEmail: string;
  customerName: string;
  accounts: Array<{
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountName: string;
  }>;
}

export async function createVirtualAccount(params: {
  accountReference: string;
  accountName: string;
  customerEmail: string;
  customerName: string;
  bvn?: string;
}): Promise<MonnifyVirtualAccount> {
  return monnifyRequest("POST", "/api/v2/bank-transfer/reserved-accounts", {
    accountReference: params.accountReference,
    accountName: params.accountName,
    currencyCode: "NGN",
    contractCode: MONNIFY_CONTRACT_CODE,
    customerEmail: params.customerEmail,
    customerName: params.customerName,
    getAllAvailableBanks: true,
    preferredBanks: ["035", "058"], // Wema + GTB
    ...(params.bvn ? { bvn: params.bvn } : {}),
  });
}

export async function getVirtualAccount(accountReference: string): Promise<MonnifyVirtualAccount> {
  return monnifyRequest("GET", `/api/v2/bank-transfer/reserved-accounts/${accountReference}`);
}

// ── BVN Verification ────────────────────────────────────────────────────────

export interface BvnMatchResult {
  name: string;
  mobile: string;
  dateOfBirth: string;
  bvn: string;
  matchStatus: string; // "FULL_MATCH" | "PARTIAL_MATCH" | "NO_MATCH"
}

export async function verifyBvn(params: {
  bvn: string;
  name: string;
  dateOfBirth: string; // YYYY-MM-DD
  mobileNo: string;
}): Promise<BvnMatchResult> {
  return monnifyRequest("POST", "/api/v1/kyc/bvn/match", {
    bvn: params.bvn,
    name: params.name,
    dateOfBirth: params.dateOfBirth,
    mobileNo: params.mobileNo,
  });
}

// ── Bank List & Account Name Lookup ────────────────────────────────────────

export interface MonnifyBank {
  name: string;
  code: string;
  ussdTemplate?: string;
  baseUssdCode?: string;
  transferUssdTemplate?: string;
}

export async function getBanks(): Promise<MonnifyBank[]> {
  const data = await monnifyRequest("GET", "/api/v1/sdk/transactions/banks");
  return Array.isArray(data) ? data : [];
}

export async function verifyBankAccount(accountNumber: string, bankCode: string): Promise<{ accountName: string; accountNumber: string; bankCode: string }> {
  return monnifyRequest("GET", `/api/v1/disbursements/account/validate?accountNumber=${accountNumber}&bankCode=${bankCode}`);
}

// ── Disbursements (Bank Transfer) ───────────────────────────────────────────

export interface DisbursementResult {
  transactionReference: string;
  paymentReference: string;
  disbursementDescription: string;
  totalAmount: number;
  totalFee: number;
  createdOn: string;
  status: string; // SUCCESS | PENDING | FAILED
}

export async function sendMoney(params: {
  amount: number;
  reference: string;
  narration: string;
  destinationBankCode: string;
  destinationAccountNumber: string;
  currency?: string;
  sourceAccountNumber: string;
}): Promise<DisbursementResult> {
  return monnifyRequest("POST", "/api/v1/disbursements/single", {
    amount: params.amount,
    reference: params.reference,
    narration: params.narration,
    destinationBankCode: params.destinationBankCode,
    destinationAccountNumber: params.destinationAccountNumber,
    currency: params.currency ?? "NGN",
    sourceAccountNumber: params.sourceAccountNumber,
  });
}

export async function getDisbursementStatus(reference: string): Promise<DisbursementResult> {
  return monnifyRequest("GET", `/api/v1/disbursements/single/summary?reference=${reference}`);
}
