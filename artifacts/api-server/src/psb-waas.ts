/**
 * 9PSB WAAS (Wallet as a Service) raw client.
 *
 * Source: "WALLET AS A SERVICE - BUEZ Final" Postman collection (July 2026), checked against
 * all 22 WALLET endpoints and their response examples.
 *
 * wallet_other_banks uses the same base URL as everything else (confirmed by 9PSB, 2026-08-04).
 * Production uses a different base URL, so it stays configurable via PSB_BASE_URL.
 *
 * wallet_upgrade_file_upload has no /api/v1/ prefix; it is served at the root of the base URL.
 */

import { recordProviderFailure, scrubProviderMessage } from "./providerDiag";

import { lazyProviderBaseUrl } from "./env";
/*
 * The sandbox default is used only outside production. The sandbox answers exactly like
 * production, so a missing PSB_BASE_URL in production would silently send everything there over
 * plain HTTP; `resolveProviderBaseUrl` refuses to start instead. See env.ts.
 */
/**
 * The WaaS host, without the `/waas` segment.
 *
 * Every path here composes `${psbBaseUrl()}/waas/...`. 9PSB's Postman `{{baseUrl}}` already
 * includes `/waas`, so pasting it verbatim would give `/waas/waas/api/v1/...` and 404 every call.
 * A trailing `/waas` is therefore stripped.
 */
const psbBaseUrlRaw = lazyProviderBaseUrl(
  "PSB_BASE_URL",
  () => process.env.PSB_BASE_URL,
  "http://102.216.128.75:9090",
);
const psbBaseUrl = (): string => psbBaseUrlRaw().replace(/\/waas\/*$/i, "");
const PSB_WAAS_USERNAME      = process.env.PSB_WAAS_USERNAME;
const PSB_WAAS_PASSWORD      = process.env.PSB_WAAS_PASSWORD;
const PSB_WAAS_CLIENT_ID     = process.env.PSB_WAAS_CLIENT_ID;
const PSB_WAAS_CLIENT_SECRET = process.env.PSB_WAAS_CLIENT_SECRET;

export const psbWaasEnabled = !!(
  PSB_WAAS_USERNAME && PSB_WAAS_PASSWORD &&
  PSB_WAAS_CLIENT_ID && PSB_WAAS_CLIENT_SECRET
);

/**
 * Describe an AUTHENTICATE response body without reproducing it.
 *
 * The request carried username, password, clientId and clientSecret, and providers often echo
 * request fields in error bodies, so only the key names and the shape of each value are logged.
 * Same convention as `describe()` for the `open_wallet` payload below.
 */
function describeAuthBody(text: string): string {
  if (!text) return "<empty body>";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON, usually a gateway HTML error page. Report the size only; HTML can carry anything.
    return `<non-JSON body, ${text.length} chars>`;
  }
  if (parsed === null || typeof parsed !== "object") return `<${typeof parsed}>`;
  const shape = Object.entries(parsed as Record<string, unknown>)
    .map(([key, value]) => {
      if (value === null) return `${key}=<null>`;
      if (typeof value === "object") return `${key}=<${Array.isArray(value) ? "array" : "object"}>`;
      const s = String(value);
      /*
       * `status`/`message`/`code` hold 9PSB's human-readable reason, so they are reported verbatim,
       * but only when short enough to be a reason rather than a payload.
       */
      if (/^(status|message|code|responseCode|error|error_description)$/i.test(key) && s.length <= 120) {
        return `${key}=${JSON.stringify(s)}`;
      }
      return `${key}=<${typeof value}, ${s.length} chars>`;
    })
    .join(" ");
  return shape || "<empty object>";
}

let cachedToken: { token: string; expiresAt: number } | null = null;

async function getToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;
  if (!psbWaasEnabled) throw new Error("9PSB WAAS credentials not configured");

  // WAAS authenticate lives at /waas/api/v1/authenticate on the shared 9PSB host, per the test
  // credentials doc (the Postman collection's {{baseUrl}}/api/v1/authenticate differs).
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), WAAS_REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(`${psbBaseUrl()}/waas/api/v1/authenticate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "*/*" },
      body: JSON.stringify({
        username:     PSB_WAAS_USERNAME,
        password:     PSB_WAAS_PASSWORD,
        clientId:     PSB_WAAS_CLIENT_ID,
        clientSecret: PSB_WAAS_CLIENT_SECRET,
      }),
      signal: controller.signal,
    });
  } catch (fetchErr: any) {
    clearTimeout(timeoutId);
    if (fetchErr.name === "AbortError" || fetchErr.message?.includes("aborted")) {
      console.error("[9PSB] AUTH TIMEOUT: authenticate did not respond within timeout");
      throw new Error(`9PSB auth timeout: authentication service did not respond within ${WAAS_REQUEST_TIMEOUT_MS}ms`);
    }
    const code = fetchErr.cause?.code ?? fetchErr.code ?? "";
    console.error(`[9PSB] AUTH NETWORK ERROR: ${fetchErr.message} (code: ${code})`);
    throw new Error(`9PSB auth network error: ${fetchErr.message}`);
  } finally {
    clearTimeout(timeoutId);
  }

  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`9PSB auth non-JSON: ${describeAuthBody(text)}`); }
  if (!res.ok) {
    const isAuthFailure = res.status === 401 || res.status === 403;
    console.error(
      `[9PSB] AUTH ${isAuthFailure ? "CREDENTIALS REJECTED" : "FAILED"}: ` +
      `HTTP ${res.status} — ${describeAuthBody(text)}`,
    );
    throw new Error(
      `9PSB auth failed (${res.status}): ${isAuthFailure ? "Invalid credentials — check PSB_WAAS_USERNAME/PASSWORD/CLIENT_ID/CLIENT_SECRET" : describeAuthBody(text)}`,
    );
  }

  const token     = data.accessToken;
  const expiresIn = Number(data.expiresIn) || 3600;
  if (!token) throw new Error(`9PSB: no accessToken in response: ${describeAuthBody(text)}`);

  cachedToken = { token, expiresAt: Date.now() + expiresIn * 1000 - 60_000 };
  return token;
}

/** Invalidate the cached token (e.g. after a 401). */
export function invalidateToken(): void {
  cachedToken = null;
}

/** Default timeout for all WAAS requests (30 seconds). */
const WAAS_REQUEST_TIMEOUT_MS = parseInt(process.env.PAYMENT_REQUEST_TIMEOUT_MS ?? "30000", 10);

/**
 * Timeout for the raw multipart KYC/KYB uploads below, which bypass `waasRequest`. Identity
 * documents get twice the JSON budget, but still need a limit so a stalled 9PSB socket cannot
 * hold the request (or the corporate-status cron) open indefinitely.
 */
const WAAS_UPLOAD_TIMEOUT_MS = WAAS_REQUEST_TIMEOUT_MS * 2;

async function waasRequest<T = any>(
  method: string,
  path: string,
  body?: object,
  baseUrl = psbBaseUrl(),
  /**
   * `answerIncludesFailure`: for endpoints where "it failed" is the answer rather than an error.
   * Only the TSQ sets it; see the throw site below.
   */
  opts: { answerIncludesFailure?: boolean } = {},
): Promise<T> {
  const token = await getToken();
  // Every WAAS business endpoint sits under /waas, like authenticate (see getToken above).

  // Hard timeout so requests do not hang when 9PSB is unresponsive.
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), WAAS_REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/waas${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (fetchErr: any) {
    clearTimeout(timeoutId);
    // Classify the fetch-level error for better upstream handling
    if (fetchErr.name === "AbortError" || fetchErr.message?.includes("aborted")) {
      const err: any = new Error(
        `9PSB request timeout: ${method} ${path} did not respond within ${WAAS_REQUEST_TIMEOUT_MS}ms`,
      );
      err.code = "ETIMEDOUT";
      console.error(`[9PSB] TIMEOUT: ${method} ${path} after ${WAAS_REQUEST_TIMEOUT_MS}ms`);
      throw err;
    }
    // Network-level errors (ECONNREFUSED, ENOTFOUND, etc.)
    const code = fetchErr.cause?.code ?? fetchErr.code ?? "";
    console.error(`[9PSB] NETWORK ERROR: ${method} ${path} — ${fetchErr.message} (code: ${code})`);
    const err: any = new Error(
      `9PSB network error: ${method} ${path} — ${fetchErr.message}`,
    );
    err.code = code || "NETWORK_ERROR";
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch {
    throw new Error(`9PSB non-JSON: ${method} ${path} → ${text.slice(0, 300)}`);
  }

  // 9PSB standard envelope: { status, responseCode, message, data, error }.
  // credit/transfer returns lowercase "success" with data.responseCode "00", e.g.
  // {"message":"Approved by Financial Institution","status":"success",
  //  "data":{"responseCode":"00","reference":"A220301204023"}}.
  // So status is compared case-insensitively, and responseCode "00"/"0" also counts as success.
  const status = String(data?.status ?? "").toUpperCase();
  const responseCode = data?.responseCode ?? data?.data?.responseCode ?? "";
  const isSuccess =
    status === "SUCCESS" || status === "PENDING" || status === "APPROVED" ||
    responseCode === "00" || responseCode === "0";
  if (!res.ok || (status && !isSuccess)) {
    // Log detailed error context for debugging
    const isAuthError = res.status === 401 || res.status === 403;
    if (isAuthError) {
      console.error(`[9PSB] AUTH ERROR on ${method} ${path}: HTTP ${res.status} — token may be expired or revoked`);
      invalidateToken(); // Force re-auth on next request
    } else {
      console.error(`[9PSB] REQUEST FAILED: ${method} ${path} — HTTP ${res.status}, status="${status}", responseCode="${responseCode}"`);
    }
    const err: any = new Error(data?.message || `9PSB ${method} ${path} failed: ${res.status}`);
    err.raw = data;
    err.httpStatus = res.status;
    /*
     * Record before throwing: classifyProviderError and the KYC routes later rewrite the error, so
     * this is the only place the provider's detail survives. providerDiag scrubs long digit runs,
     * so an echoed BVN is not stored.
     */
    recordProviderFailure("9psb", `${method} ${path}`, {
      message: data?.message ?? err.message,
      status: res.status,
      code: String(responseCode || ""),
      detail: typeof data?.data === "object" ? JSON.stringify(data.data) : undefined,
    });
    /*
     * For a status query, "this transaction failed" is the answer, not an error.
     *
     * 9PSB answers a requery for an unknown transaction with
     * `HTTP 200 {"status":"FAILED","message":"Transaction not found","data":{"responseCode":"43"}}`,
     * and the reconciler needs that to reverse a debit. Gated on `res.ok`: a 401 or 5xx is not an
     * answer about the transaction and still throws, so a broken connection is never read as
     * "failed" and refunded.
     */
    if (opts.answerIncludesFailure && res.ok) return data;
    throw err;
  }

  return data;
}

/**
 * Raw diagnostic call that returns 9PSB's answer without interpreting it.
 *
 * `waasRequest` keeps only `message` and `raw`, and later layers reclassify that, so the full
 * envelope is otherwise lost. For the admin sandbox diagnostics only. It changes no state, but
 * callers must gate it on super-admin and sandbox mode because the response can contain a real
 * person's identity record.
 */
export async function rawWaasCall(
  method: string,
  path: string,
  body?: object,
): Promise<{ url: string; httpStatus: number; ok: boolean; body: unknown }> {
  const token = await getToken();
  const url = `${psbBaseUrl()}/waas${path}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), WAAS_REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = text.slice(0, 1000); }
    return { url, httpStatus: res.status, ok: res.ok, body: parsed };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * The base URL in use, for diagnostics. Never includes credentials.
 *
 * A function rather than a constant, so a production deploy with PSB_BASE_URL unset does not
 * throw at import and can still serve the diagnostic that reports the fault.
 */
export function psbBaseUrlInUse(): string {
  return psbBaseUrl();
}

export interface PsbEnvelope<T = any> {
  status:       string;
  responseCode?: string;
  message:      string;
  data:         T;
  error?:       string;
  jwt?:         string;
}

// 1. AUTHENTICATE  POST /waas/api/v1/authenticate
//    (handled internally by getToken above)

/** Auth-only health check, safe to call at any time. */
export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  try {
    await getToken();
    return { ok: true, message: "9PSB WAAS authentication succeeded" };
  } catch (e: any) {
    return { ok: false, message: e.message };
  }
}

// 2. OPEN WALLET  POST /api/v1/open_wallet

export interface OpenWalletParams {
  bvn:                    string;
  dateOfBirth:            string; // "DD/MM/YYYY", as 9PSB open_wallet expects (not ISO)
  gender:                 number; // 0 = Male, 1 = Female, per WAAS doc §3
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
  // §3: `ninUserId` is "Mandatory where NIN is provided", and `bvn` is only
  // optional when both nin and ninUserId are supplied. Sending a NIN without
  // its ninUserId is an invalid request, so drop the partial NIN rather than
  // let 9PSB reject the whole wallet creation. The BVN alone is a valid path.
  const body: OpenWalletParams = { ...p };
  if (body.nationalIdentityNo && !body.ninUserId) {
    console.warn(
      "[9PSB] open_wallet: nationalIdentityNo supplied without ninUserId — " +
        "omitting the NIN (§3 requires both together). Proceeding with BVN only.",
    );
    delete body.nationalIdentityNo;
  }
  if (!body.bvn && !(body.nationalIdentityNo && body.ninUserId)) {
    throw new Error(
      "9PSB open_wallet (§3) requires either a bvn, or both nationalIdentityNo and ninUserId",
    );
  }

  /*
   * On failure, emit a diagnostic that can be handed to 9PSB verbatim.
   *
   * 9PSB asks for the payload and response body, and the generic handler and
   * `classifyProviderError` lose both. Each request field is described by its shape, not its value,
   * and the response is scrubbed. `gender` is printed literally because it is the field in question
   * and 0/1 is not personal data. Nothing identifying (BVN, date of birth, phone, address, name) is
   * logged.
   */
  let res: PsbEnvelope<OpenWalletResult>;
  try {
    res = await waasRequest("POST", "/api/v1/open_wallet", body);
  } catch (err: any) {
    const describe = (v: unknown): string => {
      if (v === undefined) return "<omitted>";
      if (v === null) return "<null>";
      if (typeof v === "number") return `<number>`;
      const s = String(v);
      if (s === "") return "<empty string>";
      if (/^\d+$/.test(s)) return `<${s.length} digits>`;
      return `<string, ${s.length} chars>`;
    };
    console.error(
      "[9PSB] open_wallet FAILED — request field shapes (values withheld): " +
      JSON.stringify(
        {
          bvn: describe(body.bvn),
          dateOfBirth: describe(body.dateOfBirth),
          // Literal: this is the field 9PSB asked us about.
          gender: body.gender,
          lastName: describe(body.lastName),
          otherNames: describe(body.otherNames),
          phoneNo: describe(body.phoneNo),
          transactionTrackingRef: describe(body.transactionTrackingRef),
          placeOfBirth: describe(body.placeOfBirth),
          address: describe(body.address),
          nationalIdentityNo: describe(body.nationalIdentityNo),
          ninUserId: describe(body.ninUserId),
          nextOfKinName: describe(body.nextOfKinName),
          nextOfKinPhoneNo: describe(body.nextOfKinPhoneNo),
          email: describe(body.email),
        },
        null,
        0,
      ) +
      ` | provider response: ${scrubProviderMessage(JSON.stringify(err?.raw ?? err?.message ?? "none")).slice(0, 600)}`,
    );
    throw err;
  }
  const d = res.data ?? {};
  return {
    orderRef:      d.orderRef      ?? "",
    customerID:    d.customerID    ?? "",
    fullName:      d.fullName      ?? "",
    accountNumber: d.accountNumber ?? d.orderRef ?? "",
  };
}

// 3. DEBIT WALLET  POST /api/v1/debit/transfer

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

// 4. CREDIT WALLET  POST /api/v1/credit/transfer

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

// 5. OTHER BANKS ENQUIRY  POST /api/v1/other_banks_enquiry

export interface OtherBankAccountResult {
  accountName:   string;
  accountNumber: string;
  bankCode:      string;
}

/**
 * Whether this value is a person's or business's name rather than an account number.
 *
 * 9PSB echoes the account number back next to the name, sometimes under a `number` key, so a pure
 * digit run is rejected.
 */
function looksLikeAccountName(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const s = v.trim();
  return s.length > 1 && !/^[\d\s-]+$/.test(s);
}

/**
 * The key structure of a payload, with every value discarded.
 *
 * Logged when a name enquiry succeeds but no name is found, so the real response shape can be
 * learned. Keys only, since the response holds a real person's name and account number.
 */
function payloadShape(v: unknown, depth = 0): string {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return depth >= 4 ? "[…]" : `[${v.length ? payloadShape(v[0], depth + 1) : ""}]`;
  if (typeof v !== "object") return typeof v;
  if (depth >= 4) return "{…}";
  return `{${Object.keys(v as object)
    .map((k) => `${k}:${payloadShape((v as any)[k], depth + 1)}`)
    .join(",")}}`;
}

const ACCOUNT_NAME_KEY =
  /^(account_?name|beneficiary_?name|customer_?name|acct_?name|full_?name|name)$/i;

/**
 * Pull the account name out of a 9PSB name-enquiry payload.
 *
 * The success shape is not documented: `docs/9psb-waas.postman.json` has only `{}` as its 200
 * example. So this tries the plausible paths in priority order (including `customer.account.name`,
 * which mirrors our request body), then does a bounded search for any name-like key. Containers
 * whose key mentions "bank" are skipped, because `bank.name` is the institution.
 *
 * Exported for unit testing against captured payloads.
 */
export function extractAccountName(payload: unknown): string {
  const d: any = payload ?? {};

  const direct = [
    d.customer?.account?.name,
    d.customer?.account?.accountName,
    d.accountName,
    d.account_name,
    d.AccountName,
    d.beneficiaryName,
    d.beneficiary_name,
    d.account?.name,
    d.account?.accountName,
    d.customer?.name,
    d.customerName,
    d.name,
  ];
  for (const c of direct) if (looksLikeAccountName(c)) return c.trim();

  // Bounded breadth-first sweep for anything name-shaped we did not predict.
  const queue: unknown[] = [d];
  for (let i = 0; i < 200 && queue.length; i++) {
    const node = queue.shift();
    if (!node || typeof node !== "object") continue;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (/bank/i.test(k)) continue; // the institution, not the account holder
      if (ACCOUNT_NAME_KEY.test(k) && looksLikeAccountName(v)) return v.trim();
      if (v && typeof v === "object") queue.push(v);
    }
  }
  return "";
}

/**
 * 9PSB's own institution code, as it appears in `get_banks`.
 *
 * An account at this code is one of 9PSB's own NUBANs and is looked up through `wallet_enquiry`,
 * not sent through NIBSS via `other_banks_enquiry`.
 */
export const PSB_BANK_CODE = "120001";

/** Is this bank code 9PSB itself? Tolerates padding/whitespace from a client. */
export function isPsbBankCode(bankCode: string | null | undefined): boolean {
  return String(bankCode ?? "").trim() === PSB_BANK_CODE;
}

/**
 * Name enquiry for a NUBAN held at 9PSB itself.
 *
 * `other_banks_enquiry` is an inter-bank lookup over NIBSS; `wallet_enquiry` is 9PSB's direct
 * endpoint for its own accounts. It is also the only testable name enquiry: the sandbox only
 * simulates 9PSB-to-9PSB (bank code 120001), and `wallet_enquiry` documents the name at `data.name`.
 *
 * `wallet_enquiry` also returns the holder's BVN, email, phone, tier and balances. This narrows the
 * result to `OtherBankAccountResult` (name, number, bank code) so that third-party data cannot reach
 * a route, response or log. Do not widen the return type.
 */
export async function verifyPsbWalletAccount(
  accountNumber: string,
): Promise<OtherBankAccountResult> {
  const w = await walletEnquiry(accountNumber);

  /*
   * `name` is the documented field; `firstName`/`lastName` are the fallback, since `walletEnquiry`
   * coalesces a missing name to "". `looksLikeAccountName` gates both, so an echoed account number
   * is never shown as the payee.
   */
  const composed = [w.firstName, w.lastName].filter(Boolean).join(" ").trim();
  const accountName = looksLikeAccountName(w.name)
    ? w.name.trim()
    : looksLikeAccountName(composed)
      ? composed
      : "";

  /*
   * As on the inter-bank path, an enquiry that returns no name is a failed enquiry. `isSuccessful`
   * is checked too, so a mistyped account number reads as "not found" rather than as a confirmed
   * account with a blank name.
   */
  if (!w.isSuccessful || !accountName) {
    console.error(
      `[9PSB] wallet_enquiry returned no usable account name ` +
      `(isSuccessful=${w.isSuccessful}) — payload shape: ${payloadShape(w.raw)}`,
    );
    const err: any = new Error(
      "We could not find a 9PSB account with that number. " +
      "Check the account number and try again.",
    );
    err.code = "NAME_ENQUIRY_EMPTY";
    throw err;
  }

  return {
    accountName,
    accountNumber: w.number || accountNumber,
    bankCode:      PSB_BANK_CODE,
  };
}

/**
 * The name-enquiry entry point. Every caller should use this, not the two below.
 *
 * It picks the 9PSB endpoint for the destination institution:
 *   • 120001 (9PSB itself) → `wallet_enquiry`      (direct, documented, testable today)
 *   • anything else        → `other_banks_enquiry` (inter-bank, via NIBSS)
 *
 * The branch lives here rather than in `psb-transfers.verifyBankAccount` or
 * `PsbAdapter.verifyBankAccount`, so every caller routes the same way.
 */
export async function resolveBankAccountName(
  accountNumber: string,
  bankCode:      string,
): Promise<OtherBankAccountResult> {
  if (isPsbBankCode(bankCode)) return verifyPsbWalletAccount(accountNumber);
  return verifyOtherBankAccount(accountNumber, bankCode);
}

/**
 * Inter-bank name enquiry. Prefer `resolveBankAccountName`, which routes 9PSB's own account
 * numbers to `wallet_enquiry` instead of NIBSS.
 */
export async function verifyOtherBankAccount(
  accountNumber: string,
  bankCode:      string,
): Promise<OtherBankAccountResult> {
  const res = await waasRequest("POST", "/api/v1/other_banks_enquiry", {
    customer: { account: { bank: bankCode, number: accountNumber } },
  });
  const d = res.data ?? {};

  // Look in `data` first, then the whole envelope; some 9PSB endpoints answer at the top level.
  const accountName = extractAccountName(d) || extractAccountName(res);

  /*
   * A successful HTTP call with no name in it is a failed enquiry and is reported as one.
   * Returning "" let clients show a confirmed account with a blank name and send "" as the
   * beneficiary. An account without a name is unconfirmed and must not be paid.
   */
  if (!accountName) {
    console.error(
      `[9PSB] other_banks_enquiry returned no usable account name (bank ${bankCode}) — ` +
      `payload shape: ${payloadShape(res)}`,
    );
    const err: any = new Error(
      "The bank did not return an account name for this number. " +
      "Check the account number and the bank, then try again.",
    );
    err.code = "NAME_ENQUIRY_EMPTY";
    throw err;
  }

  return {
    accountName,
    accountNumber: d.accountNumber ?? d.customer?.account?.number ?? d.account?.number ?? accountNumber,
    bankCode:      d.bankCode      ?? bankCode,
  };
}

// 6. WALLET OTHER BANKS (disbursement)  POST /api/v1/wallet_other_banks
//    Uses PSB_BASE_URL, the same host as everything else (confirmed by 9PSB 2026-08-04)

export interface WalletToOtherBankParams {
  reference:                string;
  amount:                   number;
  narration:                string;
  destinationAccountNumber: string;
  destinationBankCode:      string;
  /**
   * The beneficiary's name, as returned by a name enquiry. Required.
   *
   * 9PSB rejects a nameless disbursement after the customer has been debited, so this is not
   * optional; see the refusal in `walletToOtherBank`.
   */
  destinationAccountName:   string;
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

/**
 * Whether this disbursement error is a refusal from before 9PSB created a transaction, so it is
 * provable that no money moved and a debited customer can be refunded:
 *
 *   • `refusedBeforeDispatch`: our own pre-flight guard threw and nothing was sent.
 *   • an HTTP 4xx with no `responseCode`: 9PSB rejected it at validation (e.g. `name: ""` gives
 *     `HTTP 400 {"status":"FAILED","message":"name is required"}`, and a TSQ then returns `43`).
 *
 * Anything else (timeout, socket error, 5xx, any coded response) is an unknown outcome and goes to
 * requery and reconciliation. `96/97/98/99/68` can still settle `00` (WAAS §1), so reversing on them
 * risks a double spend.
 */
export function isRefusedBeforeDispatch(err: unknown): boolean {
  const e = err as any;
  if (!e || typeof e !== "object") return false;
  if (e.refusedBeforeDispatch === true) return true;
  const httpStatus = Number(e.httpStatus);
  if (!Number.isFinite(httpStatus) || httpStatus < 400 || httpStatus >= 500) return false;
  const raw = e.raw ?? {};
  const responseCode = raw?.responseCode ?? raw?.data?.responseCode ?? "";
  return String(responseCode) === "";
}

export async function walletToOtherBank(p: WalletToOtherBankParams): Promise<WalletToOtherBankResult> {
  /*
   * Refuse here rather than send a request 9PSB will reject. 9PSB answers a nameless request with
   * `HTTP 400 {"status":"FAILED","message":"name is required"}` after the customer is debited. The
   * type prevents omission; this catches an empty value. Do not add a default.
   */
  const beneficiaryName =
    typeof p.destinationAccountName === "string" ? p.destinationAccountName.trim() : "";
  if (!beneficiaryName) {
    const err: any = new Error(
      "Cannot dispatch a bank transfer with no beneficiary account name — " +
      "9PSB refuse the request with \"name is required\".",
    );
    err.code = "BENEFICIARY_NAME_REQUIRED";
    // Read by isRefusedBeforeDispatch: nothing left this process, so a debited
    // customer can be refunded without waiting for reconciliation.
    err.refusedBeforeDispatch = true;
    throw err;
  }

  const res = await waasRequest(
    "POST",
    "/api/v1/wallet_other_banks",
    {
      customer: {
        account: {
          bank:                p.destinationBankCode,
          name:                beneficiaryName,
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
      // §10 lists transactionType as mandatory, with default value OTHER_BANKS.
      transactionType: PSB_TXN_TYPE_OTHER_BANKS,
    },
  );
  return {
    responseCode: res.responseCode ?? res.data?.responseCode ?? "",
    message:      res.message ?? "",
    status:       res.status  ?? "",
    raw:          res,
  };
}

// 7. WALLET REQUERY (TSQ)  POST /api/v1/wallet_requery
//    Body: only { transactionId } is required.

export interface WalletRequeryResult {
  isSuccessful:    boolean;
  responseCode:    string;
  responseMessage: string;
  reference:       string;
  status:          string;
  raw:             any;
}

/**
 * §8 TRANSACTION STATUS (TSQ) request body.
 *
 * The v3.0 PDF's §8 marks five fields mandatory (transactionId, amount, transactionType,
 * transactionDate, accountNo), but 9PSB's working Postman example sends only `transactionId`.
 * So the extra fields are sent when the caller has them but never required.
 *
 * TSQ is the only way to resolve the ambiguous wallet-to-other-bank codes (09, 96, 97, 98, 99, 68);
 * per the PDF, otherwise reversal only happens by settlement after reconciliation.
 */
export interface WalletRequeryParams {
  /** Our transaction reference (same value sent as transaction.reference). */
  transactionId:    string;
  /** Optional extras, sent only when supplied. See the note above. */
  amount?:          number;
  transactionType?: string;
  /** `yyyy-MM-dd`, matching §7's fromDate/toDate, the only dated format the PDF pins down. */
  transactionDate?: string;
  accountNo?:       string;
}

export const PSB_TXN_TYPE_OTHER_BANKS = "OTHER_BANKS";

/**
 * Format a Date (or ISO string) as the `yyyy-MM-dd` TSQ/statement format, in West Africa Time
 * (Africa/Lagos), not UTC.
 *
 * A UTC date puts 00:00 to 00:59 WAT on the previous day. The date is a TSQ matching field, so a
 * wrong day reads as "not found" and leaves a debited transfer unresolved. `formatToParts` avoids
 * depending on locale field order or separators.
 */
export function toPsbApiDate(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Cannot format "${String(value)}" as a 9PSB yyyy-MM-dd date`);
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export async function walletRequery(
  p: WalletRequeryParams | string,
): Promise<WalletRequeryResult> {
  // Accept a bare reference too: that is what the Postman collection sends, and several call
  // sites only hold a reference.
  const params: WalletRequeryParams = typeof p === "string" ? { transactionId: p } : p;

  if (!params.transactionId) {
    throw new Error("9PSB wallet_requery requires a transactionId");
  }

  // Build the body with transactionId always present, and the PDF's additional
  // fields included only when the caller supplied them.
  const body: Record<string, unknown> = { transactionId: params.transactionId };
  /*
   * §8 declares `amount` as an Integer.
   *
   * Not rounded: `amount` is a matching field, so a rounded value would silently match nothing.
   * Send it only when it is an integer; omitting it falls back to the minimal transactionId-only TSQ.
   */
  if (
    params.amount !== undefined &&
    params.amount !== null &&
    Number.isInteger(params.amount)
  ) {
    body.amount = params.amount;
  }
  if (params.transactionType) body.transactionType = params.transactionType;
  if (params.transactionDate) body.transactionDate = params.transactionDate;
  if (params.accountNo) body.accountNo = params.accountNo;

  /*
   * `answerIncludesFailure`: a TSQ that answers "FAILED" has answered. See the throw site in
   * waasRequest; only this call sets it.
   */
  const res = await waasRequest("POST", "/api/v1/wallet_requery", body, psbBaseUrl(), {
    answerIncludesFailure: true,
  });
  const d = res.data ?? {};
  return {
    isSuccessful:    d.isSuccessful    ?? (d.responseCode === "00"),
    responseCode:    d.responseCode    ?? res.responseCode ?? "",
    responseMessage: d.responseMessage ?? res.message ?? "",
    reference:       d.reference       ?? params.transactionId,
    status:          d.status          ?? res.status ?? "",
    raw:             res,
  };
}

// 8. WALLET ENQUIRY  POST /api/v1/wallet_enquiry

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

// 9. WALLET STATUS  POST /api/v1/wallet_status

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

// 10. GET WALLET BY BVN  POST /api/v1/get_wallet

export async function getWalletByBvn(bvn: string): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/get_wallet", { bvn });
}

// 11. WALLET TRANSACTIONS  POST /api/v1/wallet_transactions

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

// 12. WALLET UPGRADE FILE UPLOAD  POST /wallet_upgrade_file_upload
//     No /api/v1/ prefix. Multipart form-data (handled by caller).

/**
 * Returns the raw fetch response so the caller can pipe the multipart body.
 *
 * The `/waas` prefix is required. This shares `{{baseUrl}}` with `/api/v1/wallet_upgrade` in the
 * collection (docs/9psb-waas.postman.json), and that `{{baseUrl}}` includes `/waas`.
 */
export async function walletUpgradeFileUploadRaw(formData: FormData): Promise<Response> {
  const token = await getToken();
  return fetch(`${psbBaseUrl()}/waas/wallet_upgrade_file_upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    // Do not set Content-Type; the runtime sets it with the boundary
    body: formData as any,
    signal: AbortSignal.timeout(WAAS_UPLOAD_TIMEOUT_MS),
  });
}

// 13. WALLET UPGRADE (JSON/base64)  POST /api/v1/wallet_upgrade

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

// 14. WALLET UPGRADE TIER 3 MULTIPART  POST /api/v1/walletUpgrade-tier3-multipart
//     Fields: accountNumber, bvn, proofOfAddressVerification (file), nin

export async function walletUpgradeTier3MultipartRaw(formData: FormData): Promise<Response> {
  const token = await getToken();
  return fetch(`${psbBaseUrl()}/waas/api/v1/walletUpgrade-tier3-multipart`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: formData as any,
    signal: AbortSignal.timeout(WAAS_UPLOAD_TIMEOUT_MS),
  });
}

// 15. WALLET UPGRADE TIER 3 BASE64  POST /api/v1/walletUpgrade-tier3-base64

export async function walletUpgradeTier3Base64(params: {
  accountNumber:              string;
  bvn:                        string;
  nin?:                       string;
  proofOfAddressVerification: string; // base64 image string
}): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/walletUpgrade-tier3-base64", params);
}

// 16. UPGRADE STATUS  POST /api/v1/upgrade_status

export async function upgradeStatus(accountNumber: string): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/upgrade_status", { accountNumber });
}

// 17. NOTIFICATION REQUERY  POST /api/v1/notification_requery

export async function notificationRequery(accountNumber: string, sessionID: string): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/notification_requery", { accountNumber, sessionID });
}

// 18. GET REQUEST STATUS  POST /api/v1/get_request_status

export async function getRequestStatus(accountNumber: string): Promise<PsbEnvelope> {
  return waasRequest("POST", "/api/v1/get_request_status", { accountNumber });
}

// 19 + 20. GET BANKS  GET /api/v1/get_banks  (POST /api/v1/get_banks also works)
//    Response: { data: { bankList: [{ bankName, bankCode, nibssBankCode }] } }

export interface Psb9Bank {
  name:          string;
  code:          string;
  nibssBankCode?: string;
}

let banksCache: { data: Psb9Bank[]; expiresAt: number } | null = null;
const BANKS_CACHE_TTL = 24 * 60 * 60 * 1000;

/**
 * The bank list, cached for a day.
 *
 * An empty result is never cached. 9PSB always has banks, so an empty list means the response
 * could not be parsed, and caching it would show an empty "Choose bank" dropdown for a day. The
 * empty list is returned to the caller and logged, and the next request asks 9PSB again.
 */
/**
 * Turn 9PSB's `get_banks` body into bank records, dropping anything unusable.
 *
 * Exported for testing without the network or a WAAS token. 9PSB wraps the list in
 * `data.bankList[]`, but a bare array is also accepted because the sandbox has returned one.
 * Entries missing a name or a code are dropped.
 */
export function parseBankList(raw: unknown): Psb9Bank[] {
  const container = raw as { bankList?: unknown } | null | undefined;
  const list: any[] = Array.isArray(container?.bankList)
    ? (container!.bankList as any[])
    : Array.isArray(raw)
      ? (raw as any[])
      : [];

  return list
    .map((b: any) => ({
      name:          b?.bankName  ?? b?.name  ?? "",
      code:          b?.bankCode  ?? b?.code  ?? "",
      nibssBankCode: b?.nibssBankCode ?? undefined,
    }))
    .filter((b) => b.name && b.code);
}

/** Drop the cached bank list. Exported so tests cannot leak cache state between them. */
export function resetBanksCache(): void {
  banksCache = null;
}

/** Whether a bank list is currently cached, for tests of the no-empty-cache rule. */
export function banksAreCached(): boolean {
  return banksCache !== null && Date.now() < banksCache.expiresAt;
}

export async function getBanks(forceRefresh = false): Promise<Psb9Bank[]> {
  if (!forceRefresh && banksCache && Date.now() < banksCache.expiresAt) return banksCache.data;

  const res = await waasRequest("GET", "/api/v1/get_banks");
  const raw = res.data;
  const banks = parseBankList(raw);

  if (banks.length === 0) {
    // Key names only: the body may carry account identifiers, and keys show a shape change.
    console.error(
      `[9PsbWaaS] get_banks produced no usable banks (response keys: ${
        raw && typeof raw === "object" ? Object.keys(raw).join(", ") : typeof raw
      }). NOT caching an empty list — the next request will ask 9PSB again.`,
    );
    return banks;
  }

  banksCache = { data: banks, expiresAt: Date.now() + BANKS_CACHE_TTL };
  return banks;
}

// 21. CHANGE WALLET STATUS  POST /api/v1/change_wallet_status
//    §13 documents exactly two accepted values: "ACTIVE" or "SUSPENDED".

/** §13 accepted wallet statuses. */
export type PsbWalletStatus = "ACTIVE" | "SUSPENDED";

export interface ChangeWalletStatusResult {
  newWalletStatus: string;
  responseCode:    string;
}

export async function changeWalletStatus(
  accountNumber: string,
  accountStatus: PsbWalletStatus,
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

// 22/23. IDENTITY VERIFICATION
// These endpoints are real. They are missing from the v3.0 PDF's numbered
// sections but present in the official Postman collection ("WALLET AS A SERVICE
// - BUEZ Final", folder WALLET). The PDF defers to that collection, so it is the
// authoritative contract where the two disagree.
//
//   POST /api/v1/identity/initiate    type: "OTP" | "FACIAL"
//   POST /api/v1/identity/verify-otp  completes the OTP path
//
// Flow, from the collection's saved responses:
//   FACIAL (needs `image`) → 200 { status:"SUCCESS", responseCode:"00",
//     data:{ validated, identityNo, type, firstName, lastName, middleName,
//            dateOfBirth, gender, phoneNumber, email, address } }
//   OTP                    → 200 { status:"PENDING", responseCode:"01",
//     message:"OTP sent to phone number registered on BVN/NIN record...",
//     data:{ transactionRef, maskedPhone } }
//   verify-otp success     → 200 { status:"SUCCESS", responseCode:"00",
//     data:{ ...same identity payload... } }
//   Failure examples: responseCode "96" (invalid BVN / image required),
//     "41" (invalid or expired OTP), "02" (account opening fee not configured).
//
// PENDING means "OTP dispatched, identity not yet proven".

export interface IdentityInitiateParams {
  transactionRef: string;
  bvn?:           string;
  nin?:           string;
  phoneNo:        string;
  type:           "OTP" | "FACIAL";
  image?:         string; // base64, mandatory for FACIAL ("Image is required for FACIAL verification")
}

export interface IdentityData {
  validated:    boolean;
  identityNo:   string;
  type:         "BVN" | "NIN";
  firstName:    string;
  lastName:     string;
  middleName?:  string;
  /** Collection shows both "1997-05-05" (BVN) and "09-04-1989" (NIN); do not assume one format. */
  dateOfBirth:  string;
  /** Collection shows both "Male" (BVN) and "m" (NIN); normalise before use. */
  gender:       string;
  phoneNumber?: string;
  email?:       string;
  address?:     string;
  /** Provider's own per-identity message, e.g. "Successful validation and match found". */
  message?:     string;
}

export interface IdentityInitiateResult {
  status:          "SUCCESS" | "PENDING" | "FAILED";
  responseCode:    string;
  message:         string;
  transactionRef?: string; // OTP path
  maskedPhone?:    string; // OTP path
  identityData?:   IdentityData; // FACIAL success
}

export async function identityInitiate(p: IdentityInitiateParams): Promise<IdentityInitiateResult> {
  if (p.type === "FACIAL" && !p.image) {
    throw new Error("9PSB identity/initiate: `image` is mandatory when type is FACIAL");
  }
  if (!p.bvn && !p.nin) {
    throw new Error("9PSB identity/initiate: supply either a bvn or a nin");
  }

  const body: Record<string, unknown> = {
    transactionRef: p.transactionRef,
    phoneNo:        p.phoneNo,
    type:           p.type,
  };
  if (p.bvn)   body.bvn   = p.bvn;
  if (p.nin)   body.nin   = p.nin;
  if (p.image) body.image = p.image;

  const res = await waasRequest("POST", "/api/v1/identity/initiate", body);
  const d = res.data ?? {};
  const status = String(res.status ?? "").toUpperCase();

  if (status === "SUCCESS") {
    return {
      status:       "SUCCESS",
      responseCode: res.responseCode ?? d.responseCode ?? "00",
      message:      res.message,
      identityData: mapIdentityData(d, p),
    };
  }

  // Anything that isn't SUCCESS and isn't an explicit failure is the OTP path.
  // waasRequest already throws on hard failures, so reaching here with a
  // non-SUCCESS status means PENDING (OTP dispatched).
  if (status === "FAILED") {
    return {
      status:       "FAILED",
      responseCode: res.responseCode ?? d.responseCode ?? "96",
      message:      res.message,
    };
  }

  return {
    status:         "PENDING",
    responseCode:   res.responseCode ?? d.responseCode ?? "01",
    message:        res.message,
    // Collection returns the ref inside data; fall back to what we sent.
    transactionRef: d.transactionRef ?? p.transactionRef,
    maskedPhone:    d.maskedPhone,
  };
}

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
  let res: any;
  try {
    res = await waasRequest("POST", "/api/v1/identity/verify-otp", { transactionRef, otp });
  } catch (error: any) {
    const raw = error?.raw ?? {};
    const responseCode = String(raw.responseCode ?? raw.data?.responseCode ?? "");

    /*
     * Code 41 is an OTP rejection. Treat it as a normal failed verification so the API returns a safe
     * 4xx instead of the generic classifier's misleading "completeIdentityOtp not found".
     *
     * WaaS v3.1 documents 41 in neither response-code table, so this is based on observed sandbox
     * behaviour. Ask 9PSB to document it.
     */
    if (responseCode === "41") {
      return {
        status: "FAILED",
        responseCode,
        message: raw.message || "Invalid or expired verification code. Please start BVN verification again.",
      };
    }
    throw error;
  }
  const d = res.data ?? {};
  const ok = String(res.status ?? "").toUpperCase() === "SUCCESS";
  return {
    status:       ok ? "SUCCESS" : "FAILED",
    responseCode: res.responseCode ?? d.responseCode ?? "",
    message:      res.message,
    identityData: ok ? mapIdentityData(d) : undefined,
  };
}

function mapIdentityData(d: any, p?: IdentityInitiateParams): IdentityData {
  return {
    validated:   d.validated   ?? true,
    identityNo:  d.identityNo  ?? "",
    type:        d.type        ?? (p?.bvn ? "BVN" : "NIN"),
    firstName:   d.firstName   ?? "",
    lastName:    d.lastName    ?? "",
    middleName:  d.middleName,
    dateOfBirth: d.dateOfBirth ?? "",
    gender:      d.gender      ?? "",
    phoneNumber: d.phoneNumber,
    email:       d.email,
    address:     d.address,
    message:     d.message,
  };
}

// Response-code helpers (WAAS doc §1 table)

export function mapDisbursementStatus(
  responseCode: string,
): "SUCCESS" | "PENDING" | "PROCESSING" | "FAILED" {
  if (responseCode === "00") return "SUCCESS";
  if (responseCode === "09") return "PROCESSING"; // "Request Processing In Progress", TSQ required
  if (["96", "97", "98", "99", "68"].includes(responseCode)) return "PENDING"; // ambiguous, needs TSQ
  return "FAILED";
}


// CORPORATE ACCOUNTS  (WaaS §CORPORATE)
//
// Three operations, from 9PSB's Postman collection
// (attached_assets/WALLET_AS_A_SERVICE_-_July2027.postman_collection):
//
//   POST /api/v1/corporates/submit    multipart/form-data
//   POST /api/v1/corporates/update    multipart/form-data
//   GET  /api/v1/corporates/status?tin=<tin>
//
// plus an inbound webhook delivered to our own URL with `?event=corporate-account`.
//
// Field names are the collection's formdata keys exactly, including bracketed array notation
// (`directors[0].firstName`, `accountSignatories[0].idCardFront`). Any other flattening gets
// 9PSB's generic "Validation failed".
//
// 9PSB's ID-type table lists `CEPARC` while the sample payload uses `CERPAC` (the real document).
// Both are accepted locally and passed through unchanged for 9PSB to validate. Raise with 9PSB.

/** A director or account signatory, as 9PSB names the fields. */
export interface CorporateMember {
  firstName: string;
  lastName: string;
  otherNames?: string;
  address: string;
  gender: string;
  dateOfBirth: string;
  email: string;
  phoneNo: string;
  bankVerificationNumber: string;
  nationalIdentityNo?: string;
  identificationType?: string;
  nationality?: string;
  otherNationalityType?: string;
  nextOfKinName?: string;
  nextOfKinPhoneNumber?: string;
  pep?: string;
  /** File fields, as base64 or Buffer. Signatories additionally take a signature. */
  passportPhoto?: Buffer | string;
  idCardFront?: Buffer | string;
  idCardBack?: Buffer | string;
  proofOfAddressVerification?: Buffer | string;
  signature?: Buffer | string;
}

export interface CorporateSubmitParams {
  taxIDNo: string;
  businessName: string;
  email: string;
  phoneNo: string;
  address: string;
  industrialSector: string;
  businessType: string;
  companyRegDate?: string;
  contactPersonFirstName: string;
  contactPersonLastName: string;
  webAddress?: string;
  dateIncorporated?: string;
  businessCommencementDate?: string;
  registrationNumber: string;
  postalAddress?: string;
  authorityToDebitSearch?: string;
  directors: CorporateMember[];
  accountSignatories: CorporateMember[];
  /** Company-level documents. Keys are 9PSB's own formdata names. */
  documents?: {
    cacCertificate?: Buffer | string;
    scumlCertificate?: Buffer | string;
    regulatoryLicenseFintech?: Buffer | string;
    utilityBill?: Buffer | string;
    proofOfAddressVerification?: Buffer | string;
    memart?: Buffer | string;
    tinCertificate?: Buffer | string;
    cacOrStatusReport?: Buffer | string;
    partnershipDeed?: Buffer | string;
    certificateOfRegistration?: Buffer | string;
    letterOfBoardResolution?: Buffer | string;
    letterOfReference?: Buffer | string;
    letterOfIndemnity?: Buffer | string;
  };
}

/**
 * ID types 9PSB's corporate documentation lists.
 *
 * Both spellings of the residence-permit card are accepted because 9PSB's documentation disagrees
 * with itself (see above). Values are checked against the list and otherwise passed through as entered.
 */
export const CORPORATE_ID_TYPES = [
  "NIN", "DRIVERS_LICENSE", "VOTERS_CARD", "INTERNATIONAL_PASSPORT",
  "CERPAC", "CEPARC",
] as const;

function appendFile(fd: FormData, key: string, value: Buffer | string | undefined): void {
  if (value === undefined || value === null) return;
  if (typeof value === "string") {
    // Already base64/text: 9PSB's JSON variants take base64, and their multipart form accepts a
    // text part for the same field.
    fd.append(key, value);
    return;
  }
  fd.append(key, new Blob([new Uint8Array(value)]), key);
}

function appendMember(fd: FormData, prefix: string, m: CorporateMember): void {
  const text: Array<[string, unknown]> = [
    ["firstName", m.firstName], ["lastName", m.lastName], ["otherNames", m.otherNames],
    ["address", m.address], ["gender", m.gender], ["dateOfBirth", m.dateOfBirth],
    ["email", m.email], ["phoneNo", m.phoneNo],
    ["bankVerificationNumber", m.bankVerificationNumber],
    ["nationalIdentityNo", m.nationalIdentityNo],
    ["identificationType", m.identificationType], ["nationality", m.nationality],
    ["otherNationalityType", m.otherNationalityType],
    ["nextOfKinName", m.nextOfKinName], ["nextOfKinPhoneNumber", m.nextOfKinPhoneNumber],
    ["pep", m.pep],
  ];
  for (const [k, v] of text) {
    if (v !== undefined && v !== null && v !== "") fd.append(`${prefix}.${k}`, String(v));
  }
  appendFile(fd, `${prefix}.passportPhoto`, m.passportPhoto);
  appendFile(fd, `${prefix}.idCardFront`, m.idCardFront);
  appendFile(fd, `${prefix}.idCardBack`, m.idCardBack);
  appendFile(fd, `${prefix}.proofOfAddressVerification`, m.proofOfAddressVerification);
  appendFile(fd, `${prefix}.signature`, m.signature);
}

/** Build the multipart body for submit/update. Exported so it can be tested. */
export function buildCorporateFormData(p: CorporateSubmitParams): FormData {
  const fd = new FormData();
  const scalars: Array<[string, unknown]> = [
    ["taxIDNo", p.taxIDNo], ["businessName", p.businessName], ["email", p.email],
    ["phoneNo", p.phoneNo], ["address", p.address],
    ["industrialSector", p.industrialSector], ["businessType", p.businessType],
    ["companyRegDate", p.companyRegDate],
    ["contactPersonFirstName", p.contactPersonFirstName],
    ["contactPersonLastName", p.contactPersonLastName],
    ["webAddress", p.webAddress], ["dateIncorporated", p.dateIncorporated],
    ["businessCommencementDate", p.businessCommencementDate],
    ["registrationNumber", p.registrationNumber], ["postalAddress", p.postalAddress],
    ["authorityToDebitSearch", p.authorityToDebitSearch],
  ];
  for (const [k, v] of scalars) {
    if (v !== undefined && v !== null && v !== "") fd.append(k, String(v));
  }

  // Bracketed indices are the wire field names in 9PSB's collection, not a JSON
  // shape. Emitting `directors[0].firstName` is what their parser expects.
  p.directors.forEach((d, i) => appendMember(fd, `directors[${i}]`, d));
  p.accountSignatories.forEach((s, i) => appendMember(fd, `accountSignatories[${i}]`, s));

  for (const [k, v] of Object.entries(p.documents ?? {})) {
    appendFile(fd, k, v as Buffer | string | undefined);
  }
  return fd;
}

/** POST /api/v1/corporates/submit. Returns the raw response for the caller to read. */
export async function corporateSubmitRaw(p: CorporateSubmitParams): Promise<Response> {
  const token = await getToken();
  return fetch(`${psbBaseUrl()}/waas/api/v1/corporates/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    // No Content-Type; the runtime sets it with the multipart boundary.
    body: buildCorporateFormData(p) as any,
    signal: AbortSignal.timeout(WAAS_UPLOAD_TIMEOUT_MS),
  });
}

/** POST /api/v1/corporates/update. Same body shape, for correcting a submission. */
export async function corporateUpdateRaw(p: CorporateSubmitParams): Promise<Response> {
  const token = await getToken();
  return fetch(`${psbBaseUrl()}/waas/api/v1/corporates/update`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: buildCorporateFormData(p) as any,
    signal: AbortSignal.timeout(WAAS_UPLOAD_TIMEOUT_MS),
  });
}

export interface CorporateStatusResult {
  /** APPROVED | DECLINED | PENDING | "" when unknown. */
  finalStatus: string;
  tin: string;
  accountNumber?: string;
  accountName?: string;
  /** Per-item rejection reasons, keyed by field. */
  declinedItems?: Record<string, unknown>;
  members?: Array<{ bvn?: string; name?: string; type?: string; status?: string; declinedItems?: Record<string, unknown> }>;
  raw: any;
}

/**
 * GET /api/v1/corporates/status?tin=<tin>
 *
 * Keyed on the TIN, so the TIN is mandatory on our application record.
 */
export async function corporateStatus(tin: string): Promise<CorporateStatusResult> {
  const token = await getToken();
  const res = await fetch(
    `${psbBaseUrl()}/waas/api/v1/corporates/status?tin=${encodeURIComponent(tin)}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(WAAS_REQUEST_TIMEOUT_MS),
    },
  );
  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }

  const org = data?.organization ?? data?.data?.organization ?? {};
  return {
    finalStatus: String(data?.finalStatus ?? org?.status ?? "").toUpperCase(),
    tin: org?.tin ?? tin,
    accountNumber: org?.accountNumber,
    accountName: org?.accountName,
    declinedItems: org?.declinedItems,
    members: data?.members ?? data?.data?.members,
    raw: data,
  };
}


// QR CODES  (WaaS §QR)
//
// Six endpoints, from 9PSB's Postman collection (mirrored in docs/9psb-waas.postman.json):
//
//   POST /api/v1/qr/merchant         register a merchant, get a merchantNo
//   POST /api/v1/qr/fixed            reusable code (a shopfront code)
//   POST /api/v1/qr/dynamic          single-order code for one specific amount
//   GET  /api/v1/qr/properties       decode a codeUrl back into its fields
//   POST /api/v1/qr/bulk-merchants   many merchants at once
//   POST /api/v1/qr/bulk-fixed       many fixed codes under one merchant
//
// 1. `codeUrl` is the EMVCo/NIBSS TLV payload string, not an image, e.g.
//    "0002010102111531**999166**...5916Indaboski Agency6007Nigeria63041F92".
//    The client renders it.
// 2. These endpoints create codes others scan to pay a merchant. None settles a scanned
//    third-party code, so PulsePay cannot yet pay a NIBSS QR through 9PSB.
//    `getQrCodeProperties` can identify one of our own merchants for internal settlement.
// 3. A "00" response does not mean every item succeeded. 9PSB's bulk-merchants example returns
//    "00" with "0 of 2 merchants created" and both in data.failed, so the bulk functions return
//    the successful/failed split.
// 4. Echoed request fields are not reliable (9PSB's dynamic-QR example echoes a different
//    reference and email). Our reference is the source of truth; theirs is stored alongside.

/** Digits only, exactly 10: a 9PSB/NUBAN wallet account number. */
const QR_ACCOUNT_NO_RE = /^\d{10}$/;

export interface QrMerchantParams {
  name: string;
  email: string;
  address: string;
  /** Tax Identification Number. 9PSB keys merchant identity on this. */
  tin: string;
  /** The 9PSB wallet NUBAN that QR settlements should land in. */
  accountNo: string;
  /**
   * Who absorbs the NIBSS QR fee.
   *
   * Not optional: either the merchant receives less than the price or the customer pays more, so
   * callers must choose explicitly.
   */
  merchantBearsFee: boolean;
}

export interface QrMerchantResult {
  /** 9PSB's merchant identifier, e.g. "M0000033800". Required; see below. */
  merchantNo: string;
  name: string;
  tin: string;
  accountNo: string;
  accountName: string;
  merchantBearsFee: boolean;
  raw: any;
}

/**
 * Register a merchant so codes can be issued against it.
 *
 * Throws when 9PSB return a success envelope with no `merchantNo`, since no code can be issued
 * without one.
 */
export async function createQrMerchant(p: QrMerchantParams): Promise<QrMerchantResult> {
  if (!p.name?.trim())    throw new Error("9PSB qr/merchant requires a merchant name");
  if (!p.tin?.trim())     throw new Error("9PSB qr/merchant requires a TIN");
  if (!QR_ACCOUNT_NO_RE.test(String(p.accountNo ?? "").trim())) {
    throw new Error("9PSB qr/merchant requires a 10-digit settlement accountNo");
  }

  const res = await waasRequest("POST", "/api/v1/qr/merchant", {
    name:             p.name.trim(),
    email:            String(p.email ?? "").trim(),
    address:          String(p.address ?? "").trim(),
    tin:              p.tin.trim(),
    accountNo:        String(p.accountNo).trim(),
    merchantBearsFee: p.merchantBearsFee,
  });

  const d = res.data ?? {};
  const merchantNo = String(d.merchantNo ?? "").trim();
  if (!merchantNo) {
    const err: any = new Error(
      "9PSB accepted the merchant registration but returned no merchantNo — " +
      "nothing can be issued against it, so it is not a usable merchant.",
    );
    err.code = "QR_MERCHANT_NO_MISSING";
    throw err;
  }

  return {
    merchantNo,
    name:             d.name ?? p.name,
    tin:              d.tin  ?? p.tin,
    accountNo:        d.accountNo ?? p.accountNo,
    accountName:      d.accountName ?? "",
    // Read back what 9PSB recorded, not what we asked for, so the merchant sees who really pays the fee.
    merchantBearsFee: d.merchantBearsFee ?? p.merchantBearsFee,
    raw: res,
  };
}

export interface QrFixedParams {
  /** Our reference. Source of truth for correlation; see note 4 above. */
  reference: string;
  merchantNo: string;
  subMerchantName: string;
  phoneNo?: string;
  email?: string;
  /** When true, the code always asks for exactly `fixedAmount`. */
  isFixedAmount?: boolean;
  fixedAmount?: number;
}

export interface QrCodeResult {
  /** EMVCo TLV payload, not an image. */
  codeUrl: string;
  /** Whatever 9PSB echoed back. May not equal what we sent; see note 4. */
  providerReference: string;
  merchantNo: string;
  subMerchantNo: string;
  name: string;
  email: string;
  phoneNo: string;
  type: "FIXED" | "DYNAMIC" | string;
  fixedAmount: number | null;
  orderNo: string | null;
  orderSn: string | null;
  createdAt: string;
  raw: any;
}

function mapQrCode(d: any): QrCodeResult {
  return {
    codeUrl:           String(d.codeUrl ?? ""),
    providerReference: String(d.reference ?? ""),
    merchantNo:        String(d.merchantNo ?? ""),
    subMerchantNo:     String(d.subMerchantNo ?? ""),
    name:              d.name  ?? "",
    email:             d.email ?? "",
    phoneNo:           d.phoneNo ?? "",
    type:              d.type ?? "",
    // Absent on some shapes and null for non-fixed codes. Coerce to null rather than 0, which
    // would render as ₦0.00 on a payment screen.
    fixedAmount:       d.fixedAmount === undefined || d.fixedAmount === null ? null : Number(d.fixedAmount),
    orderNo:           d.orderNo ?? null,
    orderSn:           d.orderSn ?? null,
    createdAt:         d.createdAt ?? "",
    raw:               d,
  };
}

/** A code with no payload cannot be rendered or scanned, so never return one. */
function assertCodeUrl(mapped: QrCodeResult, what: string): QrCodeResult {
  if (!mapped.codeUrl) {
    const err: any = new Error(
      `9PSB reported ${what} generated but returned no codeUrl — there is ` +
      `nothing to render or scan, so this is a failure, not a success.`,
    );
    err.code = "QR_CODE_URL_MISSING";
    throw err;
  }
  return mapped;
}

/**
 * Create a reusable ("fixed") QR code, the shopfront code a merchant prints.
 *
 * "Fixed" means the code is long-lived, not the amount; `isFixedAmount` pins the amount separately.
 */
export async function createFixedQrCode(p: QrFixedParams): Promise<QrCodeResult> {
  if (!p.reference?.trim())  throw new Error("9PSB qr/fixed requires a reference");
  if (!p.merchantNo?.trim()) throw new Error("9PSB qr/fixed requires a merchantNo");

  const res = await waasRequest("POST", "/api/v1/qr/fixed", {
    reference:       p.reference.trim(),
    merchantNo:      p.merchantNo.trim(),
    subMerchantName: String(p.subMerchantName ?? "").trim(),
    phoneNo:         String(p.phoneNo ?? "").trim(),
    email:           String(p.email ?? "").trim(),
    isFixedAmount:   p.isFixedAmount ?? false,
    fixedAmount:     p.fixedAmount ?? 0,
  });
  return assertCodeUrl(mapQrCode(res.data ?? {}), "a fixed QR code");
}

export interface QrDynamicParams {
  reference: string;
  amount: number;
  /** Which sub-merchant (i.e. which fixed code's identity) this order sits under. */
  subMerchantNo: string;
  customerName?: string;
  customerEmail?: string;
  customerPhoneNo?: string;
}

/**
 * Create a single-order ("dynamic") QR code for one specific amount.
 *
 * The amount is baked into the payload, so the payer cannot alter it. Requires a `subMerchantNo`,
 * which exists only once a fixed code has been created.
 */
export async function createDynamicQrCode(p: QrDynamicParams): Promise<QrCodeResult> {
  if (!p.reference?.trim())     throw new Error("9PSB qr/dynamic requires a reference");
  if (!p.subMerchantNo?.trim()) throw new Error("9PSB qr/dynamic requires a subMerchantNo");
  if (!Number.isFinite(p.amount) || p.amount <= 0) {
    throw new Error("9PSB qr/dynamic requires a positive amount");
  }

  const res = await waasRequest("POST", "/api/v1/qr/dynamic", {
    reference:       p.reference.trim(),
    amount:          p.amount,
    subMerchantNo:   p.subMerchantNo.trim(),
    customerName:    String(p.customerName ?? "").trim(),
    customerEmail:   String(p.customerEmail ?? "").trim(),
    customerPhoneNo: String(p.customerPhoneNo ?? "").trim(),
  });
  return assertCodeUrl(mapQrCode(res.data ?? {}), "a dynamic QR code");
}

export interface QrProperties {
  type: "FIXED" | "DYNAMIC" | string;
  /** null (not 0) for a fixed code with no amount baked in. */
  amount: number | null;
  orderSn: string | null;
  merchantName: string;
  merchantNo: string;
  subMerchantNo: string;
  countryCode: string;
  countryName: string;
  institutionNumber: string;
  forwardingNumber: string;
  crcCode: string;
  raw: any;
}

/**
 * Decode a codeUrl back into its fields.
 *
 * A codeUrl embeds the merchant's display name, which contains spaces (e.g.
 * "...5916Indaboski Agency6007Nigeria63041F92"), so it must go through encodeURIComponent.
 */
export async function getQrCodeProperties(codeUrl: string): Promise<QrProperties> {
  const raw = String(codeUrl ?? "").trim();
  if (!raw) throw new Error("9PSB qr/properties requires a codeUrl");

  const res = await waasRequest(
    "GET",
    `/api/v1/qr/properties?codeUrl=${encodeURIComponent(raw)}`,
  );
  const d = res.data ?? {};
  return {
    type:              d.type ?? "",
    amount:            d.amount === undefined || d.amount === null ? null : Number(d.amount),
    orderSn:           d.orderSn ?? null,
    merchantName:      d.merchantName ?? "",
    merchantNo:        String(d.merchantNo ?? ""),
    subMerchantNo:     String(d.subMerchantNo ?? ""),
    countryCode:       d.countryCode ?? "",
    countryName:       d.countryName ?? "",
    institutionNumber: String(d.institutionNumber ?? ""),
    forwardingNumber:  String(d.forwardingNumber ?? ""),
    crcCode:           String(d.crcCode ?? ""),
    raw:               d,
  };
}

export interface QrBulkMerchantOutcome {
  successful: QrMerchantResult[];
  failed: { name: string | null; tin: string | null; reason: string }[];
  /** 9PSB's own summary line, e.g. "0 of 2 merchants created". */
  message: string;
  raw: any;
}

/**
 * Register many merchants at once.
 *
 * Returns both lists rather than a boolean, because the documented success response is
 * responseCode "00" with message "0 of 2 merchants created" and two items in data.failed, and
 * `waasRequest` does not throw on that.
 */
export async function createQrMerchantsBulk(
  merchants: QrMerchantParams[],
): Promise<QrBulkMerchantOutcome> {
  if (!Array.isArray(merchants) || merchants.length === 0) {
    throw new Error("9PSB qr/bulk-merchants requires at least one merchant");
  }

  const res = await waasRequest(
    "POST",
    "/api/v1/qr/bulk-merchants",
    // The documented body is a bare JSON array, not an object wrapper.
    merchants.map((p) => ({
      name:             String(p.name ?? "").trim(),
      email:            String(p.email ?? "").trim(),
      address:          String(p.address ?? "").trim(),
      tin:              String(p.tin ?? "").trim(),
      accountNo:        String(p.accountNo ?? "").trim(),
      merchantBearsFee: p.merchantBearsFee,
    })) as unknown as object,
  );

  const d = res.data ?? {};
  const successful: QrMerchantResult[] = (Array.isArray(d.successful) ? d.successful : [])
    .map((row: any) => ({
      merchantNo:       String(row.merchantNo ?? ""),
      name:             row.name ?? "",
      tin:              row.tin ?? "",
      accountNo:        row.accountNo ?? "",
      accountName:      row.accountName ?? "",
      merchantBearsFee: row.merchantBearsFee ?? false,
      raw:              row,
    }))
    // A "successful" row with no merchantNo cannot have anything issued against
    // it, so it does not belong in the successful list.
    .filter((m: QrMerchantResult) => !!m.merchantNo);

  const failed = (Array.isArray(d.failed) ? d.failed : []).map((row: any) => ({
    name:   row.name ?? null,
    tin:    row.tin  ?? null,
    reason: String(row.reason ?? "unspecified"),
  }));

  return { successful, failed, message: String(res.message ?? ""), raw: res };
}

export interface QrBulkFixedParams {
  merchantNo: string;
  reference: string;
  batchList: {
    name: string;
    email?: string;
    phoneNo?: string;
    isFixedAmount?: boolean;
    fixedAmount?: number;
  }[];
}

/**
 * Create many fixed codes under one merchant.
 *
 * 9PSB derive per-item references by suffixing ours ("2024090516420000", "2024090516420000-1"),
 * so ours is a batch reference. Correlate by `subMerchantNo`, which is unique per code.
 *
 * A batch can be partly good, so entries without a payload are dropped from `codes` and counted in
 * `rejected` instead of throwing.
 */
export async function createFixedQrCodesBulk(
  p: QrBulkFixedParams,
): Promise<{ codes: QrCodeResult[]; rejected: number; message: string; raw: any }> {
  if (!p.merchantNo?.trim()) throw new Error("9PSB qr/bulk-fixed requires a merchantNo");
  if (!p.reference?.trim())  throw new Error("9PSB qr/bulk-fixed requires a batch reference");
  if (!Array.isArray(p.batchList) || p.batchList.length === 0) {
    throw new Error("9PSB qr/bulk-fixed requires a non-empty batchList");
  }

  const res = await waasRequest("POST", "/api/v1/qr/bulk-fixed", {
    merchantNo: p.merchantNo.trim(),
    reference:  p.reference.trim(),
    batchList:  p.batchList.map((b) => ({
      name:          String(b.name ?? "").trim(),
      email:         String(b.email ?? "").trim(),
      phoneNo:       String(b.phoneNo ?? "").trim(),
      isFixedAmount: b.isFixedAmount ?? false,
      fixedAmount:   b.fixedAmount ?? 0,
    })),
  });

  // The documented success payload here is an array at data, not an object.
  const rows: any[] = Array.isArray(res.data) ? res.data : Array.isArray(res.data?.codes) ? res.data.codes : [];
  const mapped = rows.map(mapQrCode);
  const codes = mapped.filter((c) => !!c.codeUrl);
  return {
    codes,
    rejected: mapped.length - codes.length,
    message:  String(res.message ?? ""),
    raw:      res,
  };
}
