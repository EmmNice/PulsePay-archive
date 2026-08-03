/**
 * Monnify API client — virtual accounts, BVN verification, bank transfers.
 * Gracefully degrades when MONNIFY_API_KEY / MONNIFY_SECRET_KEY are not set.
 */

const MONNIFY_API_KEY = process.env.MONNIFY_API_KEY;
const MONNIFY_SECRET_KEY = process.env.MONNIFY_SECRET_KEY;
export const MONNIFY_CONTRACT_CODE = process.env.MONNIFY_CONTRACT_CODE || "";
// Default to sandbox unless MONNIFY_BASE_URL is explicitly set to production
const MONNIFY_BASE_URL = process.env.MONNIFY_BASE_URL || "https://sandbox.monnify.com";

export const monnifyEnabled = !!(MONNIFY_API_KEY && MONNIFY_SECRET_KEY && MONNIFY_CONTRACT_CODE);
export const transferProviderEnabled = monnifyEnabled; // uniform name for the transfers.ts dispatcher
export const monnifyIsSandbox = MONNIFY_BASE_URL.includes("sandbox.monnify.com");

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
    signal: AbortSignal.timeout(30_000), // 30 s — prevents indefinite hang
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

export async function monnifyRequest<T = any>(
  method: string,
  path: string,
  body?: object,
  options?: { idempotencyKey?: string },
): Promise<T> {
  const token = await getToken();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  // Idempotency-Key prevents duplicate payouts on retries (POST only)
  if (options?.idempotencyKey && method !== "GET") {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }
  const res = await fetch(`${MONNIFY_BASE_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000), // 30 s — prevents indefinite hang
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

// Converts YYYY-MM-DD → DD-MMM-YYYY as required by Monnify's BVN endpoint.
// e.g. "2003-06-23" → "23-Jun-2003"
const MONTH_ABBR = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
function formatBvnDate(isoDate: string): string {
  const d = new Date(isoDate + "T00:00:00Z");
  if (isNaN(d.getTime())) throw new Error(`Invalid date format: ${isoDate}. Use YYYY-MM-DD`);
  return `${String(d.getUTCDate()).padStart(2, "0")}-${MONTH_ABBR[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

export async function verifyBvn(params: {
  bvn: string;
  name: string;
  dateOfBirth: string; // Accepts YYYY-MM-DD — converted internally to DD-MMM-YYYY
  mobileNo: string;
}): Promise<BvnMatchResult> {
  // Monnify's correct BVN details-match endpoint (replaces deprecated /api/v1/kyc/bvn/match)
  return monnifyRequest("POST", "/api/v1/vas/bvn-details-match", {
    bvn: params.bvn,
    name: params.name,
    dateOfBirth: formatBvnDate(params.dateOfBirth), // DD-MMM-YYYY e.g. "23-Jun-2003"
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

// In-memory cache for bank list (refreshed every 24h) — the list rarely changes
let banksCache: { data: MonnifyBank[]; expiresAt: number } | null = null;
const BANKS_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

export async function getBanks(forceRefresh = false): Promise<MonnifyBank[]> {
  if (!forceRefresh && banksCache && Date.now() < banksCache.expiresAt) {
    return banksCache.data;
  }

  // Monnify official endpoint for the full list of supported banks
  const data = await monnifyRequest("GET", "/api/v1/banks");
  const banks: MonnifyBank[] = (Array.isArray(data) ? data : [])
    .map((b: any) => ({
      name: b.name,
      code: b.code,
      ussdTemplate: b.ussdTemplate,
      baseUssdCode: b.baseUssdCode,
      transferUssdTemplate: b.transferUssdTemplate,
    }))
    .filter((b: MonnifyBank) => b.name && b.code) // drop malformed entries
    .sort((a: MonnifyBank, b: MonnifyBank) => a.name.localeCompare(b.name));

  banksCache = { data: banks, expiresAt: Date.now() + BANKS_CACHE_TTL };
  console.log(`[Monnify] Fetched ${banks.length} banks from /api/v1/banks (cached for 24h)`);
  return banks;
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
  idempotencyKey?: string; // Stable key to prevent double-debit on retries
}): Promise<DisbursementResult> {
  return monnifyRequest(
    "POST",
    "/api/v1/disbursements/single",
    {
      amount: params.amount,
      reference: params.reference,
      narration: params.narration,
      destinationBankCode: params.destinationBankCode,
      destinationAccountNumber: params.destinationAccountNumber,
      currency: params.currency ?? "NGN",
      sourceAccountNumber: params.sourceAccountNumber,
    },
    { idempotencyKey: params.idempotencyKey },
  );
}

export async function getDisbursementStatus(reference: string): Promise<DisbursementResult> {
  return monnifyRequest("GET", `/api/v1/disbursements/single/summary?reference=${reference}`);
}

// ── Transaction Status Query (server-side verification) ──────────────────────
// Called inside the webhook handler BEFORE crediting any wallet.
// Provides a second layer of truth independent of the webhook payload.
export interface MonnifyTransactionStatus {
  paymentStatus: string;       // "PAID" | "PENDING" | "FAILED" | "OVERPAID" | "PARTIALLY_PAID"
  amountPaid: number;
  settledAmount: number;
  paymentReference: string;
  transactionReference: string;
  product: { reference: string; type: string };
}

export async function queryTransaction(transactionReference: string): Promise<MonnifyTransactionStatus> {
  return monnifyRequest(
    "GET",
    `/api/v2/merchant/transactions/query?transactionReference=${encodeURIComponent(transactionReference)}`,
  );
}
