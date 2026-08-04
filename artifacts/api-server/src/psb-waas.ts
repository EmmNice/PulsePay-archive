/**
 * 9PSB WAAS (Wallet as a Service) raw client.
 *
 * Source: "WALLET AS A SERVICE - BUEZ Final" Postman collection (July 2026),
 * confirmed against all 22 WALLET endpoints including real response examples.
 *
 * NOTE: 9PSB confirmed (2026-08-04) that wallet_other_banks uses the SAME
 * base URL as everything else — no separate PSB_BASE_URL2 needed. 9PSB will
 * provide a different base URL for production go-live, so this stays fully
 * configurable via the PSB_BASE_URL env var.
 *
 * NOTE: wallet_upgrade_file_upload has NO /api/v1/ prefix — it's served at
 * the root of the base URL.
 */

const PSB_BASE_URL = process.env.PSB_BASE_URL || "http://102.216.128.75:9090";
const PSB_WAAS_USERNAME      = process.env.PSB_WAAS_USERNAME;
const PSB_WAAS_PASSWORD      = process.env.PSB_WAAS_PASSWORD;
const PSB_WAAS_CLIENT_ID     = process.env.PSB_WAAS_CLIENT_ID;
const PSB_WAAS_CLIENT_SECRET = process.env.PSB_WAAS_CLIENT_SECRET;

export const psbWaasEnabled = !!(
  PSB_WAAS_USERNAME && PSB_WAAS_PASSWORD &&
  PSB_WAAS_CLIENT_ID && PSB_WAAS_CLIENT_SECRET
);

// ── Auth / token cache ────────────────────────────────────────────────────────

let cachedToken: { token: string; expiresAt: number } | null = null;

async function getToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;
  if (!psbWaasEnabled) throw new Error("9PSB WAAS credentials not configured");

  // NOTE: WAAS authenticate lives at /waas/api/v1/authenticate on the shared
  // 9PSB host — confirmed against the real test credentials doc (differs from
  // the Postman collection's {{baseUrl}}/api/v1/authenticate placeholder).
  const res = await fetch(`${PSB_BASE_URL}/waas/api/v1/authenticate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "*/*" },
    body: JSON.stringify({
      username:     PSB_WAAS_USERNAME,
      password:     PSB_WAAS_PASSWORD,
      clientId:     PSB_WAAS_CLIENT_ID,
      clientSecret: PSB_WAAS_CLIENT_SECRET,
    }),
  });

  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`9PSB auth non-JSON: ${text.slice(0, 300)}`); }
  if (!res.ok) throw new Error(`9PSB auth failed ${res.status}: ${text.slice(0, 300)}`);

  const token     = data.accessToken;
  const expiresIn = Number(data.expiresIn) || 3600;
  if (!token) throw new Error(`9PSB: no accessToken in response: ${text.slice(0, 300)}`);

  cachedToken = { token, expiresAt: Date.now() + expiresIn * 1000 - 60_000 };
  return token;
}

/** Invalidate the cached token (e.g. after a 401). */
export function invalidateToken(): void {
  cachedToken = null;
}

// ── Generic request helper ────────────────────────────────────────────────────

async function waasRequest<T = any>(
  method: string,
  path: string,
  body?: object,
  baseUrl = PSB_BASE_URL,
): Promise<T> {
  const token = await getToken();
  // BUG FOUND 2026-08-04 via live E2E test: every WAAS business endpoint sits
  // under /waas (same as authenticate — see getToken above), but this was
  // building bare "${baseUrl}${path}" with no /waas prefix, so open_wallet
  // (and all 18 other waasRequest call sites) 404'd. Never caught before
  // because prior diagnostics only exercised authenticate, which builds its
  // URL separately and already had /waas hardcoded in.
  const res = await fetch(`${baseUrl}/waas${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch {
    throw new Error(`9PSB non-JSON: ${method} ${path} → ${text.slice(0, 300)}`);
  }

  // 9PSB standard envelope: { status, responseCode, message, data, error }
  // CONFIRMED 2026-08-04 via live sandbox: credit/transfer returns lowercase
  // "success" (not "SUCCESS") alongside data.responseCode "00" — e.g.
  // {"message":"Approved by Financial Institution","status":"success",
  //  "data":{"responseCode":"00","reference":"A220301204023"}}.
  // Our uppercase-only check was misreading real approvals as failures.
  // Normalize case, and also accept responseCode "00"/"0" as an unambiguous
  // success signal regardless of how `status` is cased.
  const status = String(data?.status ?? "").toUpperCase();
  const responseCode = data?.responseCode ?? data?.data?.responseCode ?? "";
  const isSuccess =
    status === "SUCCESS" || status === "PENDING" || status === "APPROVED" ||
    responseCode === "00" || responseCode === "0";
  if (!res.ok || (status && !isSuccess)) {
    const err: any = new Error(data?.message || `9PSB ${method} ${path} failed: ${res.status}`);
    err.raw = data;
    throw err;
  }

  return data;
}

// ── Standard response envelope ────────────────────────────────────────────────
export interface PsbEnvelope<T = any> {
  status:       string;
  responseCode?: string;
  message:      string;
  data:         T;
  error?:       string;
  jwt?:         string;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. AUTHENTICATE  POST /waas/api/v1/authenticate
//    (handled internally by getToken above)
// ─────────────────────────────────────────────────────────────────────────────

/** Auth-only health check — safe to call anytime. */
export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  try {
    await getToken();
    return { ok: true, message: "9PSB WAAS authentication succeeded" };
  } catch (e: any) {
    return { ok: false, message: e.message };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. OPEN WALLET  POST /api/v1/open_wallet
// ─────────────────────────────────────────────────────────────────────────────

export interface OpenWalletParams {
  bvn:                    string;
  dateOfBirth:            string; // "DD/MM/YYYY"
  gender:                 number; // 1 = Male, 2 = Female
  lastName:               string;
  otherNames:             string;
  phoneNo:                string;
  transactionTrackingRef: string; // unique reference per request
  placeOfBirth:           string;
  address:                string;
  nationalIdentityNo?:    string;
  ninUserId?:             string;
  nextOfKinPhoneNo?:      string;
  nextOfKinName?:         string;
  email:                  string;
}

export interface OpenWalletResult {
  orderRef:      string; // also the account number
  customerID:    string;
  fullName:      string;
  accountNumber: string;
}

export async function openWallet(p: OpenWalletParams): Promise<OpenWalletResult> {
  const res: PsbEnvelope<OpenWalletResult> = await waasRequest("POST", "/api/v1/open_wallet", p);
  const d = res.data ?? {};
  return {
    orderRef:      d.orderRef      ?? "",
    customerID:    d.customerID    ?? "",
    fullName:      d.fullName      ?? "",
    accountNumber: d.accountNumber ?? d.orderRef ?? "",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. DEBIT WALLET  POST /api/v1/debit/transfer
// ─────────────────────────────────────────────────────────────────────────────

export interface WalletTransferParams {
  accountNo:           string;
  narration:           string;
  totalAmount:         number;
  transactionId:       string;
  merchantFeeAccount?: string;
  merchantFeeAmount?:  string;
  isFee?:              boolean;
}

export async function debitWallet(p: WalletTransferParams): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/debit/transfer", {
    accountNo:     p.accountNo,
    narration:     p.narration,
    totalAmount:   p.totalAmount,
    transactionId: p.transactionId,
    merchant: {
      isFee:              p.isFee ?? false,
      merchantFeeAccount: p.merchantFeeAccount ?? "",
      merchantFeeAmount:  p.merchantFeeAmount  ?? "",
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. CREDIT WALLET  POST /api/v1/credit/transfer
// ─────────────────────────────────────────────────────────────────────────────

export async function creditWallet(p: WalletTransferParams): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/credit/transfer", {
    accountNo:     p.accountNo,
    narration:     p.narration,
    totalAmount:   p.totalAmount,
    transactionId: p.transactionId,
    merchant: {
      isFee:              p.isFee ?? false,
      merchantFeeAccount: p.merchantFeeAccount ?? "",
      merchantFeeAmount:  p.merchantFeeAmount  ?? "",
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. OTHER BANKS ENQUIRY  POST /api/v1/other_banks_enquiry
// ─────────────────────────────────────────────────────────────────────────────

export interface OtherBankAccountResult {
  accountName:   string;
  accountNumber: string;
  bankCode:      string;
}

export async function verifyOtherBankAccount(
  accountNumber: string,
  bankCode:      string,
): Promise<OtherBankAccountResult> {
  const res = await waasRequest("POST", "/api/v1/other_banks_enquiry", {
    customer: { account: { bank: bankCode, number: accountNumber } },
  });
  const d = res.data ?? {};
  return {
    accountName:   d.accountName   ?? d.name          ?? d.account?.name ?? "",
    accountNumber: d.accountNumber ?? d.account?.number ?? accountNumber,
    bankCode:      d.bankCode      ?? bankCode,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. WALLET OTHER BANKS (disbursement)  POST /api/v1/wallet_other_banks
//    Uses PSB_BASE_URL (confirmed by 9PSB 2026-08-04 — same host as everything else)
// ─────────────────────────────────────────────────────────────────────────────

export interface WalletToOtherBankParams {
  reference:                string;
  amount:                   number;
  narration:                string;
  destinationAccountNumber: string;
  destinationBankCode:      string;
  destinationAccountName?:  string;
  senderAccountNumber:      string; // PulsePay's 9PSB WAAS float wallet
  senderName?:              string;
  merchantFeeAccount?:      string;
  merchantFeeAmount?:       string;
  isFee?:                   boolean;
}

export interface WalletToOtherBankResult {
  responseCode: string; // "00" = approved, "09" = processing, others = failed/pending
  message:      string;
  status:       string;
  raw:          any;
}

export async function walletToOtherBank(p: WalletToOtherBankParams): Promise<WalletToOtherBankResult> {
  const res = await waasRequest(
    "POST",
    "/api/v1/wallet_other_banks",
    {
      customer: {
        account: {
          bank:                p.destinationBankCode,
          name:                p.destinationAccountName ?? "",
          number:              p.destinationAccountNumber,
          senderaccountnumber: p.senderAccountNumber,
          sendername:          p.senderName ?? "PulsePay",
        },
      },
      narration: p.narration,
      order: {
        amount:      String(p.amount),
        country:     "NGA",
        currency:    "NGN",
        description: p.narration,
      },
      transaction: { reference: p.reference },
      merchant: {
        isFee:              p.isFee ?? false,
        merchantFeeAccount: p.merchantFeeAccount ?? "",
        merchantFeeAmount:  p.merchantFeeAmount  ?? "",
      },
    },
  );
  return {
    responseCode: res.responseCode ?? res.data?.responseCode ?? "",
    message:      res.message ?? "",
    status:       res.status  ?? "",
    raw:          res,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. WALLET REQUERY (TSQ)  POST /api/v1/wallet_requery
//    Body: only { transactionId } — the API does not need other fields.
// ─────────────────────────────────────────────────────────────────────────────

export interface WalletRequeryResult {
  isSuccessful:    boolean;
  responseCode:    string;
  responseMessage: string;
  reference:       string;
  status:          string;
  raw:             any;
}

export async function walletRequery(transactionId: string): Promise<WalletRequeryResult> {
  const res = await waasRequest("POST", "/api/v1/wallet_requery", { transactionId });
  const d = res.data ?? {};
  return {
    isSuccessful:    d.isSuccessful    ?? (d.responseCode === "00"),
    responseCode:    d.responseCode    ?? res.responseCode ?? "",
    responseMessage: d.responseMessage ?? res.message ?? "",
    reference:       d.reference       ?? transactionId,
    status:          d.status          ?? res.status ?? "",
    raw:             res,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. WALLET ENQUIRY  POST /api/v1/wallet_enquiry
// ─────────────────────────────────────────────────────────────────────────────

export interface WalletEnquiryResult {
  name:             string;
  number:           string;
  email:            string;
  status:           string;
  phoneNo:          string;
  firstName:        string;
  lastName:         string;
  tier:             string;
  ledgerBalance:    number;
  availableBalance: number;
  maximumBalance:   number;
  maximumDeposit:   string;
  bvn:              string;
  nuban:            string;
  freezeStatus:     string;
  lienStatus:       string;
  pndstatus:        string;
  isSuccessful:     boolean;
  raw:              any;
}

export async function walletEnquiry(accountNo: string): Promise<WalletEnquiryResult> {
  const res = await waasRequest("POST", "/api/v1/wallet_enquiry", { accountNo });
  const d = res.data ?? {};
  return {
    name:             d.name             ?? "",
    number:           d.number           ?? d.nuban ?? accountNo,
    email:            d.email            ?? "",
    status:           d.status           ?? "",
    phoneNo:          d.phoneNo          ?? d.phoneNuber ?? "", // API has a typo: "phoneNuber"
    firstName:        d.firstName        ?? "",
    lastName:         d.lastName         ?? "",
    tier:             d.tier             ?? "",
    ledgerBalance:    Number(d.ledgerBalance)    || 0,
    availableBalance: Number(d.availableBalance) || 0,
    maximumBalance:   Number(d.maximumBalance)   || 0,
    maximumDeposit:   d.maximumDeposit   ?? "",
    bvn:              d.bvn              ?? "",
    nuban:            d.nuban            ?? "",
    freezeStatus:     d.freezeStatus     ?? "",
    lienStatus:       d.lienStatus       ?? "",
    pndstatus:        d.pndstatus        ?? "",
    isSuccessful:     d.isSuccessful     ?? (d.responseCode === "00"),
    raw:              res,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. WALLET STATUS  POST /api/v1/wallet_status
// ─────────────────────────────────────────────────────────────────────────────

export interface WalletStatusResult {
  walletStatus: string;
  responseCode: string;
}

export async function walletStatus(accountNo: string): Promise<WalletStatusResult> {
  const res = await waasRequest("POST", "/api/v1/wallet_status", { accountNo });
  const d = res.data ?? {};
  return {
    walletStatus: d.walletStatus ?? "",
    responseCode: d.responseCode ?? res.responseCode ?? "",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. GET WALLET BY BVN  POST /api/v1/get_wallet
// ─────────────────────────────────────────────────────────────────────────────

export async function getWalletByBvn(bvn: string): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/get_wallet", { bvn });
}

// ─────────────────────────────────────────────────────────────────────────────
// 11. WALLET TRANSACTIONS  POST /api/v1/wallet_transactions
// ─────────────────────────────────────────────────────────────────────────────

export interface WalletTransactionsParams {
  accountNumber: string;
  fromDate:      string; // "YYYY-MM-DD"
  toDate:        string; // "YYYY-MM-DD"
  numberOfItems: string; // string per API spec, e.g. "100"
}

export async function walletTransactions(p: WalletTransactionsParams): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/wallet_transactions", {
    accountNumber: p.accountNumber,
    fromDate:      p.fromDate,
    toDate:        p.toDate,
    numberOfItems: p.numberOfItems,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 12. WALLET UPGRADE FILE UPLOAD  POST /wallet_upgrade_file_upload
//     ⚠️  No /api/v1/ prefix. Multipart form-data (handled by caller).
// ─────────────────────────────────────────────────────────────────────────────

/** Returns the raw fetch response so the caller can pipe the multipart body. */
export async function walletUpgradeFileUploadRaw(formData: FormData): Promise<Response> {
  const token = await getToken();
  return fetch(`${PSB_BASE_URL}/wallet_upgrade_file_upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    // Do NOT set Content-Type — the browser/node sets it with the boundary
    body: formData as any,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 13. WALLET UPGRADE (JSON/base64)  POST /api/v1/wallet_upgrade
// ─────────────────────────────────────────────────────────────────────────────

export interface WalletUpgradeParams {
  accountNumber:              string;
  bvn:                        string;
  nin?:                       string;
  accountName:                string;
  channelType:                string;
  phoneNumber:                string;
  tier:                       string; // "1" | "2" | "3"
  email:                      string;
  userPhoto?:                 string; // base64
  idType?:                    string;
  idNumber?:                  string;
  idIssueDate?:               string;
  idExpiryDate?:              string;
  idCardFront?:               string; // base64
  idCardBack?:                string; // base64
  houseNumber?:               string;
  streetName?:                string;
  state?:                     string;
  city?:                      string;
  localGovernment?:           string;
  approvalStatus?:            string;
  pep?:                       string;
  customerSignature?:         string; // base64
  utilityBill?:               string; // base64
  nearestLandmark?:           string;
  placeOfBirth?:              string;
  proofOfAddressVerification?: string; // base64
}

export async function walletUpgrade(p: WalletUpgradeParams): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/wallet_upgrade", p);
}

// ─────────────────────────────────────────────────────────────────────────────
// 14. WALLET UPGRADE TIER 3 MULTIPART  POST /api/v1/walletUpgrade-tier3-multipart
//     Fields: accountNumber, bvn, proofOfAddressVerification (file), nin
// ─────────────────────────────────────────────────────────────────────────────

export async function walletUpgradeTier3MultipartRaw(formData: FormData): Promise<Response> {
  const token = await getToken();
  return fetch(`${PSB_BASE_URL}/api/v1/walletUpgrade-tier3-multipart`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: formData as any,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 15. WALLET UPGRADE TIER 3 BASE64  POST /api/v1/walletUpgrade-tier3-base64
// ─────────────────────────────────────────────────────────────────────────────

export async function walletUpgradeTier3Base64(params: {
  accountNumber:              string;
  bvn:                        string;
  nin?:                       string;
  proofOfAddressVerification: string; // base64 image string
}): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/walletUpgrade-tier3-base64", params);
}

// ─────────────────────────────────────────────────────────────────────────────
// 16. UPGRADE STATUS  POST /api/v1/upgrade_status
// ─────────────────────────────────────────────────────────────────────────────

export async function upgradeStatus(accountNumber: string): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/upgrade_status", { accountNumber });
}

// ─────────────────────────────────────────────────────────────────────────────
// 17. NOTIFICATION REQUERY  POST /api/v1/notification_requery
// ─────────────────────────────────────────────────────────────────────────────

export async function notificationRequery(accountNumber: string, sessionID: string): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/notification_requery", { accountNumber, sessionID });
}

// ─────────────────────────────────────────────────────────────────────────────
// 18. GET REQUEST STATUS  POST /api/v1/get_request_status
// ─────────────────────────────────────────────────────────────────────────────

export async function getRequestStatus(accountNumber: string): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/get_request_status", { accountNumber });
}

// ─────────────────────────────────────────────────────────────────────────────
// 19 + 20. GET BANKS  GET /api/v1/get_banks  (POST /api/v1/get_banks also works)
//    Response: { data: { bankList: [{ bankName, bankCode, nibssBankCode }] } }
// ─────────────────────────────────────────────────────────────────────────────

export interface Psb9Bank {
  name:          string;
  code:          string;
  nibssBankCode?: string;
}

let banksCache: { data: Psb9Bank[]; expiresAt: number } | null = null;
const BANKS_CACHE_TTL = 24 * 60 * 60 * 1000;

export async function getBanks(forceRefresh = false): Promise<Psb9Bank[]> {
  if (!forceRefresh && banksCache && Date.now() < banksCache.expiresAt) return banksCache.data;

  const res = await waasRequest("GET", "/api/v1/get_banks");
  const raw = res.data;

  // API wraps in data.bankList[]
  const list: any[] = Array.isArray(raw?.bankList)
    ? raw.bankList
    : Array.isArray(raw)
      ? raw
      : [];

  const banks: Psb9Bank[] = list
    .map((b: any) => ({
      name:          b.bankName  ?? b.name  ?? "",
      code:          b.bankCode  ?? b.code  ?? "",
      nibssBankCode: b.nibssBankCode ?? undefined,
    }))
    .filter((b) => b.name && b.code);

  banksCache = { data: banks, expiresAt: Date.now() + BANKS_CACHE_TTL };
  return banks;
}

// ─────────────────────────────────────────────────────────────────────────────
// 21. CHANGE WALLET STATUS  POST /api/v1/change_wallet_status
//    accountStatus: "ACTIVE" | "INACTIVE" | "FREEZE" | "DORMANT"
// ─────────────────────────────────────────────────────────────────────────────

export interface ChangeWalletStatusResult {
  newWalletStatus: string;
  responseCode:    string;
}

export async function changeWalletStatus(
  accountNumber: string,
  accountStatus: string,
): Promise<ChangeWalletStatusResult> {
  const res = await waasRequest("POST", "/api/v1/change_wallet_status", {
    accountNumber,
    accountStatus,
  });
  const d = res.data ?? {};
  return {
    newWalletStatus: d.newWalletStatus ?? accountStatus,
    responseCode:    d.responseCode    ?? res.responseCode ?? "",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 22. IDENTITY INITIATE  POST /api/v1/identity/initiate
//    type: "OTP" | "FACIAL"
//    For FACIAL: returns SUCCESS immediately with verified identity data.
//    For OTP: returns PENDING with masked phone; caller must call identityVerifyOtp.
// ─────────────────────────────────────────────────────────────────────────────

export interface IdentityInitiateParams {
  transactionRef: string;
  bvn?:           string;
  nin?:           string;
  phoneNo:        string;
  type:           "OTP" | "FACIAL";
  image?:         string; // base64 — required for FACIAL
}

export interface IdentityData {
  validated:    boolean;
  identityNo:   string;
  type:         "BVN" | "NIN";
  firstName:    string;
  lastName:     string;
  middleName?:  string;
  dateOfBirth:  string;
  gender:       string;
  phoneNumber?: string;
  email?:       string;
  address?:     string;
}

export interface IdentityInitiateResult {
  status:         "SUCCESS" | "PENDING" | "FAILED";
  responseCode:   string;
  message:        string;
  transactionRef?: string; // returned on OTP path
  maskedPhone?:   string;  // returned on OTP path
  identityData?:  IdentityData; // returned on FACIAL success
}

export async function identityInitiate(p: IdentityInitiateParams): Promise<IdentityInitiateResult> {
  const body: any = {
    transactionRef: p.transactionRef,
    phoneNo:        p.phoneNo,
    type:           p.type,
  };
  if (p.bvn) body.bvn  = p.bvn;
  if (p.nin) body.nin  = p.nin;
  if (p.image) body.image = p.image;

  const res = await waasRequest("POST", "/api/v1/identity/initiate", body);
  const d = res.data ?? {};

  if (res.status === "SUCCESS") {
    return {
      status:       "SUCCESS",
      responseCode: res.responseCode ?? d.responseCode ?? "00",
      message:      res.message,
      identityData: {
        validated:   d.validated    ?? true,
        identityNo:  d.identityNo   ?? "",
        type:        d.type         ?? (p.bvn ? "BVN" : "NIN"),
        firstName:   d.firstName    ?? "",
        lastName:    d.lastName     ?? "",
        middleName:  d.middleName,
        dateOfBirth: d.dateOfBirth  ?? "",
        gender:      d.gender       ?? "",
        phoneNumber: d.phoneNumber,
        email:       d.email,
        address:     d.address,
      },
    };
  }

  // PENDING — OTP sent
  return {
    status:         "PENDING",
    responseCode:   res.responseCode ?? d.responseCode ?? "01",
    message:        res.message,
    transactionRef: d.transactionRef,
    maskedPhone:    d.maskedPhone,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 23. IDENTITY VERIFY OTP  POST /api/v1/identity/verify-otp
// ─────────────────────────────────────────────────────────────────────────────

export interface IdentityVerifyOtpResult {
  status:        "SUCCESS" | "FAILED";
  responseCode:  string;
  message:       string;
  identityData?: IdentityData;
}

export async function identityVerifyOtp(
  transactionRef: string,
  otp:            string,
): Promise<IdentityVerifyOtpResult> {
  const res = await waasRequest("POST", "/api/v1/identity/verify-otp", { transactionRef, otp });
  const d = res.data ?? {};
  return {
    status:       res.status === "SUCCESS" ? "SUCCESS" : "FAILED",
    responseCode: res.responseCode ?? d.responseCode ?? "",
    message:      res.message,
    identityData: res.status === "SUCCESS" ? {
      validated:   d.validated   ?? true,
      identityNo:  d.identityNo  ?? "",
      type:        d.type        ?? "BVN",
      firstName:   d.firstName   ?? "",
      lastName:    d.lastName    ?? "",
      middleName:  d.middleName,
      dateOfBirth: d.dateOfBirth ?? "",
      gender:      d.gender      ?? "",
      phoneNumber: d.phoneNumber,
      email:       d.email,
      address:     d.address,
    } : undefined,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Response-code helpers (WAAS doc §1 table)
// ─────────────────────────────────────────────────────────────────────────────

export function mapDisbursementStatus(
  responseCode: string,
): "SUCCESS" | "PENDING" | "PROCESSING" | "FAILED" {
  if (responseCode === "00") return "SUCCESS";
  if (responseCode === "09") return "PROCESSING"; // "Request Processing In Progress" — TSQ required
  if (["96", "97", "98", "99", "68"].includes(responseCode)) return "PENDING"; // ambiguous — needs TSQ
  return "FAILED";
}
