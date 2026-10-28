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

import { recordProviderFailure, scrubProviderMessage } from "./providerDiag";

import { lazyProviderBaseUrl } from "./env";
/*
 * The sandbox default is used ONLY outside production.
 *
 * This was a bare `process.env.PSB_BASE_URL || "http://102.216.128.75:9090"`, so a
 * missing or misspelled variable in production silently pointed every wallet,
 * transfer and bill operation at 9PSB's SANDBOX over plain HTTP — and they would
 * all appear to succeed, because the sandbox answers exactly like production.
 * `resolveProviderBaseUrl` refuses to start instead. See env.ts.
 */
/**
 * The WaaS host, WITHOUT the `/waas` segment.
 *
 * Every path in this module composes `${psbBaseUrl()}/waas/...`, so the configured
 * value must stop at the host. 9PSB's own Postman collection resolves its
 * `{{baseUrl}}` variable to a value that ALREADY includes `/waas` — their requests
 * read `{{baseUrl}}/api/v1/wallet_upgrade` while ours must read
 * `${host}/waas/api/v1/wallet_upgrade` to reach the same endpoint.
 *
 * So an operator handed `{{baseUrl}}` by 9PSB and pasting it verbatim into
 * PSB_BASE_URL would produce `/waas/waas/api/v1/...` and 404 every single call.
 * A trailing `/waas` is therefore stripped here rather than trusted. This module
 * has been broken by exactly this class of mistake before — see the note in
 * `waasRequest` about all 19 call sites 404'ing on a missing prefix.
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

// ── Auth / token cache ────────────────────────────────────────────────────────

/**
 * Describe an AUTHENTICATE response body without reproducing it.
 *
 * The three diagnostics on the auth path used to interpolate `text.slice(0, 300)`.
 * That is the response to a request whose body carried `username`, `password`,
 * `clientId` and `clientSecret`, and one of those diagnostics fires on a 2xx whose
 * only fault is a missing `accessToken` — i.e. on a body that plausibly contains
 * token material under a name we did not expect. Providers echo request fields back
 * in error envelopes routinely, so "the provider would have to be chatty for this to
 * leak" is a bet, not a control.
 *
 * What an operator actually needs from a failed authentication is the status and
 * which keys came back, so that is what this gives them: key names, and the shape of
 * each value. Same convention as the `describe()` used for the `open_wallet` payload
 * further down this file, applied to a response instead of a request.
 */
function describeAuthBody(text: string): string {
  if (!text) return "<empty body>";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON — almost always an HTML error page from a gateway. Report the size
    // and nothing else; an HTML body can carry anything.
    return `<non-JSON body, ${text.length} chars>`;
  }
  if (parsed === null || typeof parsed !== "object") return `<${typeof parsed}>`;
  const shape = Object.entries(parsed as Record<string, unknown>)
    .map(([key, value]) => {
      if (value === null) return `${key}=<null>`;
      if (typeof value === "object") return `${key}=<${Array.isArray(value) ? "array" : "object"}>`;
      const s = String(value);
      /*
       * `status`/`message`/`code` are the fields 9PSB puts its human-readable reason
       * in, and they are the whole point of the diagnostic — so they are reported
       * verbatim, but only when short enough to be a reason rather than a payload.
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

  // NOTE: WAAS authenticate lives at /waas/api/v1/authenticate on the shared
  // 9PSB host — confirmed against the real test credentials doc (differs from
  // the Postman collection's {{baseUrl}}/api/v1/authenticate placeholder).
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

// ── Generic request helper ────────────────────────────────────────────────────

/** Default timeout for all WAAS requests (30 seconds). */
const WAAS_REQUEST_TIMEOUT_MS = parseInt(process.env.PAYMENT_REQUEST_TIMEOUT_MS ?? "30000", 10);

/**
 * Timeout for the raw multipart KYC/KYB uploads below, which return the Response to their caller
 * instead of going through `waasRequest`. They carry identity documents, so they get twice the
 * JSON budget, but they must still have one: without a signal a stalled 9PSB socket holds the
 * request (or the cron pass polling corporate status) open indefinitely.
 */
const WAAS_UPLOAD_TIMEOUT_MS = WAAS_REQUEST_TIMEOUT_MS * 2;

async function waasRequest<T = any>(
  method: string,
  path: string,
  body?: object,
  baseUrl = psbBaseUrl(),
  /**
   * `answerIncludesFailure` — for endpoints where "it failed" is the ANSWER rather
   * than an error. See the note on the throw site below; only the TSQ sets it.
   */
  opts: { answerIncludesFailure?: boolean } = {},
): Promise<T> {
  const token = await getToken();
  // BUG FOUND 2026-08-04 via live E2E test: every WAAS business endpoint sits
  // under /waas (same as authenticate — see getToken above), but this was
  // building bare "${baseUrl}${path}" with no /waas prefix, so open_wallet
  // (and all 18 other waasRequest call sites) 404'd. Never caught before
  // because prior diagnostics only exercised authenticate, which builds its
  // URL separately and already had /waas hardcoded in.

  // AbortController enforces a hard timeout so requests don't hang indefinitely
  // when 9PSB is unresponsive (the root cause of the BVN verification "not
  // responding" issue).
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
     * Record before throwing, because everything above this point is lost by the
     * time a route sees the error: classifyProviderError rewrites it into a
     * provider-agnostic type, and the KYC routes then map that to a customer
     * sentence. Diagnosing "why did verification fail" from the outside meant
     * having nothing but a response code. providerDiag scrubs long digit runs, so
     * a BVN echoed back in a provider message cannot come to rest here.
     */
    recordProviderFailure("9psb", `${method} ${path}`, {
      message: data?.message ?? err.message,
      status: res.status,
      code: String(responseCode || ""),
      detail: typeof data?.data === "object" ? JSON.stringify(data.data) : undefined,
    });
    /*
     * For a STATUS QUERY, "this transaction failed" is the answer — not an error.
     *
     * Throwing it away is what left a debited customer permanently unresolvable.
     * The transfer reconciler asks 9PSB what happened via `wallet_requery`, and a
     * transaction they have no record of answers
     * `HTTP 200 {"status":"FAILED","message":"Transaction not found","data":{"responseCode":"43"}}`
     * (probed 2026-09-09). Because the envelope says FAILED, this branch threw, so
     * the reconciler's `catch (qErr)` treated a DEFINITIVE "no such transfer" as
     * indistinguishable from a transient network error and `continue`d — for ever.
     * The one answer that authorises a reversal was the one answer it could not
     * see, so the customer stayed debited and the transfer stayed `pending`.
     *
     * Gated on `res.ok`, deliberately: an HTTP 2xx means the provider answered the
     * question we asked. A 401 or a 5xx is not an answer about the transaction and
     * still throws, so a broken connection can never be read as "it failed" —
     * which would be the mirror-image bug, refunding a payout that had succeeded.
     */
    if (opts.answerIncludesFailure && res.ok) return data;
    throw err;
  }

  return data;
}

/**
 * Raw diagnostic call — returns 9PSB's answer without interpreting it.
 *
 * `waasRequest` throws on any non-success envelope, and the thrown error keeps
 * only `message` plus `raw`, which is then re-classified further up the stack.
 * By the time an identity failure reaches a route it has been through two
 * translation layers, so "responseCode 41" is all that survives — not the
 * message, not the data, not which reference the provider actually recognised.
 * Diagnosing an identity problem without provider logs needs the unedited
 * envelope.
 *
 * Exported for the admin sandbox diagnostics only. It performs no state change
 * of its own; callers must gate it on super-admin and sandbox mode, because the
 * response can contain a real person's identity record.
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
 * A FUNCTION, not a resolved constant. As a constant it evaluated at module load,
 * which reintroduced exactly the eager-throw problem `lazyProviderBaseUrl` exists
 * to avoid: a production deploy with PSB_BASE_URL unset would die during import,
 * before it could serve the very diagnostic endpoint that reports the fault.
 */
export function psbBaseUrlInUse(): string {
  return psbBaseUrl();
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
  dateOfBirth:            string; // "DD/MM/YYYY" — verified by 9PSB open_wallet response (not ISO)
  gender:                 number; // 0 = Male, 1 = Female — per WAAS doc §3 exactly as documented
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
  // optional when BOTH nin and ninUserId are supplied. Sending a NIN without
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
   * 9PSB's answer to our provisioning questions (2026-08-29) was "kindly share the
   * payload and response body", and we could not: the generic handler logs only
   * `status` and `responseCode`, and by the time the error reaches a route it has been
   * through `classifyProviderError` and a customer-facing message, so the provider's
   * own wording is gone. Reproducing a failure on demand is not an option either —
   * it happens to real customers during identity verification.
   *
   * So the request is described FIELD BY FIELD with values replaced by their shape,
   * and the provider's response is included scrubbed. `gender` is the exception and is
   * printed literally: it is the field under dispute, 0/1 is not personal data, and the
   * whole point is to show 9PSB what we sent.
   *
   * Nothing identifying is emitted. A BVN, date of birth, phone number, address and
   * full name are all in this payload, and a log line is the wrong place for every one
   * of them.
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
          // Literal, deliberately: this is the field 9PSB asked us about.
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

/**
 * Is this value a person's / business's name, as opposed to an account number?
 *
 * 9PSB echoes the account number back alongside the name, and in some payload
 * variants the number is what sits under a key called `number` next to `name`.
 * A pure digit run is therefore rejected outright: sending money to an account
 * whose "name" is 9041572827 is the same failure as sending it with no name.
 */
function looksLikeAccountName(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const s = v.trim();
  return s.length > 1 && !/^[\d\s-]+$/.test(s);
}

/**
 * The key structure of a payload, with every value discarded.
 *
 * Printed when a name enquiry succeeds but no name can be found. The whole
 * reason this bug survived is that the failure was silent: `?? ""` turned an
 * unrecognised payload shape into a confident empty answer, and nothing was
 * logged, so the shape 9PSB actually returns was never learnable from the
 * outside. Keys only — a name enquiry response contains a real person's name
 * and account number, neither of which belongs in a log line.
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
 * The success shape is genuinely not documented: `docs/9psb-waas.postman.json`
 * ships `{}` as its only 200 example for this endpoint, so the field name cannot
 * be read off the contract. The previous implementation guessed three paths
 * (`accountName`, `name`, `account.name`) and silently returned "" for anything
 * else — including `customer.account.name`, which is the shape that mirrors the
 * request body we send.
 *
 * So: try the known-plausible paths in priority order, then fall back to a
 * bounded search for any name-ish key. Containers whose key mentions "bank" are
 * skipped — `bank.name` is the institution, and returning "Paycom(opay)" as the
 * account holder's name would be worse than returning nothing.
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
 * Named rather than written inline because it is now a routing decision, not just a
 * label: an account at this code is one of 9PSB's own NUBANs and is looked up through
 * `wallet_enquiry`, not pushed out through NIBSS via `other_banks_enquiry`.
 */
export const PSB_BANK_CODE = "120001";

/** Is this bank code 9PSB itself? Tolerates padding/whitespace from a client. */
export function isPsbBankCode(bankCode: string | null | undefined): boolean {
  return String(bankCode ?? "").trim() === PSB_BANK_CODE;
}

/**
 * Name enquiry for a NUBAN held at 9PSB itself.
 *
 * ## Why this is separate from `other_banks_enquiry`
 *
 * `other_banks_enquiry` is an *inter-bank* lookup — it leaves 9PSB and goes out over
 * NIBSS. Asking it about 9PSB's own account is asking the network to route back to the
 * institution we are already talking to, and 9PSB have a direct endpoint for exactly
 * this: `wallet_enquiry`, which takes a bare `accountNo` and no bank at all.
 *
 * It also happens to be the only name enquiry that can be TESTED right now. 9PSB have
 * confirmed (2026-08-04, re-confirmed 2026-08-29) that their sandbox only simulates
 * 9PSB-to-9PSB, bank code 120001, and that other Nigerian banks work only in
 * production. And unlike `other_banks_enquiry` — whose success shape is still unknown,
 * because the only 200 example we were given is `{}` — `wallet_enquiry` has a
 * documented response with the name at `data.name`. So this path is verifiable and the
 * other one is not, which is why sending 120001 through the inter-bank call was
 * silently costing us our only testable case.
 *
 * ## What must not leak
 *
 * `wallet_enquiry` answers with far more than a name: the account holder's BVN, email,
 * phone number, tier, and their ledger and available BALANCES. That is a third party's
 * personal and financial data. This function deliberately narrows the result to
 * `OtherBankAccountResult` — name, number, bank code — so the extra fields cannot reach
 * a route, a response body, or a log. Do not widen the return type.
 */
export async function verifyPsbWalletAccount(
  accountNumber: string,
): Promise<OtherBankAccountResult> {
  const w = await walletEnquiry(accountNumber);

  /*
   * `name` is the documented field. `firstName`/`lastName` are the fallback, because
   * `walletEnquiry` coalesces a missing name to "" rather than throwing and a wallet
   * that carries only its parts is still an identified account.
   *
   * `looksLikeAccountName` gates both, so an echoed account number can never be
   * presented to a customer as the person they are about to pay.
   */
  const composed = [w.firstName, w.lastName].filter(Boolean).join(" ").trim();
  const accountName = looksLikeAccountName(w.name)
    ? w.name.trim()
    : looksLikeAccountName(composed)
      ? composed
      : "";

  /*
   * Same invariant as the inter-bank path, for the same reason: an enquiry that returns
   * no name is a FAILED enquiry. `isSuccessful` is checked alongside it because a
   * non-existent wallet is the expected answer to a mistyped account number, and that
   * must read as "not found", never as a confirmed account with a blank name.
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
 * THE name-enquiry entry point. Every caller should use this, not the two below.
 *
 * It picks the right 9PSB endpoint for the destination institution:
 *   • 120001 (9PSB itself) → `wallet_enquiry`      — direct, documented, testable today
 *   • anything else        → `other_banks_enquiry` — inter-bank, via NIBSS
 *
 * The branch lives here, in the provider module, rather than in either of the two
 * seams that call it (`psb-transfers.verifyBankAccount` and
 * `PsbAdapter.verifyBankAccount`). Putting it in one seam would have left the other
 * still routing 9PSB accounts over NIBSS, and a third seam added later would not think
 * to ask. Deciding it once, at the point where the provider's endpoints are known, is
 * what makes it impossible to get wrong.
 */
export async function resolveBankAccountName(
  accountNumber: string,
  bankCode:      string,
): Promise<OtherBankAccountResult> {
  if (isPsbBankCode(bankCode)) return verifyPsbWalletAccount(accountNumber);
  return verifyOtherBankAccount(accountNumber, bankCode);
}

/**
 * Inter-bank name enquiry. Prefer `resolveBankAccountName` — it routes 9PSB's own
 * account numbers to `wallet_enquiry` instead of sending them out over NIBSS.
 */
export async function verifyOtherBankAccount(
  accountNumber: string,
  bankCode:      string,
): Promise<OtherBankAccountResult> {
  const res = await waasRequest("POST", "/api/v1/other_banks_enquiry", {
    customer: { account: { bank: bankCode, number: accountNumber } },
  });
  const d = res.data ?? {};

  // Look in `data` first, then the whole envelope — some 9PSB endpoints answer at
  // the top level rather than nesting under `data`.
  const accountName = extractAccountName(d) || extractAccountName(res);

  /*
   * A successful HTTP call with no name in it is a FAILED enquiry, and must be
   * reported as one.
   *
   * This is the bug behind "I put the account number and the name doesn't
   * appear": `accountName` was coalesced to "" here, the route then answered
   * `{ resolved: true, accountName: "" }`, and both clients read `resolved` as
   * the success signal — so the UI drew its green confirmed-account tick beside
   * an empty string and unlocked Continue. The customer got a form that looked
   * verified, and `POST /api/transfers/external` was handed "" as the
   * beneficiary name. Failing loudly is the only safe answer: no name means the
   * account is unconfirmed, and unconfirmed accounts do not get paid.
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
  /**
   * The beneficiary's name, as returned by a name enquiry. MANDATORY.
   *
   * Optional-with-a-`?? ""`-default is what caused every external transfer to fail
   * while the customer was debited — see the refusal in `walletToOtherBank`. It is
   * required here so a caller that does not hold a name fails to compile rather
   * than failing in production.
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
 * Was this disbursement error a refusal that happened BEFORE 9PSB created a
 * transaction — i.e. is it provable that no money moved?
 *
 * This distinction decides whether a debited customer can be refunded, so it is
 * drawn from evidence rather than from the error message:
 *
 *   • `refusedBeforeDispatch` — our own pre-flight guard threw. Nothing was sent.
 *
 *   • an HTTP 4xx whose body carries NO `responseCode` — 9PSB rejected the request
 *     at validation, before it entered their transaction flow. Probed against the
 *     sandbox on 2026-09-09: `name: ""` answers
 *     `HTTP 400 {"status":"FAILED","message":"name is required"}` with no
 *     responseCode, and a TSQ on that same reference then answers responseCode
 *     `43` / "Transaction not found". The same request carrying a name answers
 *     `HTTP 200 responseCode "00"`.
 *
 * Everything else is explicitly NOT this: a timeout, a socket error, any 5xx, and
 * any envelope that DOES carry a responseCode all mean the outcome is unknown, and
 * an unknown outcome must go to requery and reconciliation. `96/97/98/99/68` are
 * the codes the WAAS §1 table says can still settle `00`, so treating a coded
 * response as "never dispatched" would authorise a reversal on a payout that is
 * still in flight — a double spend.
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
   * Refuse, here, rather than sending a request 9PSB will reject.
   *
   * This parameter used to be optional and defaulted to `""`, and that single
   * `?? ""` was the whole of the "every bank transfer fails" defect: the route had
   * the beneficiary name — a name enquiry 38 seconds earlier had returned it — and
   * simply never passed it, so every dispatch went out nameless and came back
   * `HTTP 400 {"status":"FAILED","message":"name is required"}` with the customer
   * already debited.
   *
   * The type now makes omission a compile error; this guard covers the value being
   * present but empty, which the type cannot see. It is the same reasoning as
   * `verifyOtherBankAccount`'s refusal above: an empty name is never a result, and
   * re-adding a default here would quietly restore the bug.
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
      // §10 lists transactionType as Mandatory with default value OTHER_BANKS.
      // It was previously omitted entirely.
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

/**
 * §8 TRANSACTION STATUS (TSQ) request body.
 *
 * ⚠ THE PDF AND THE POSTMAN COLLECTION DISAGREE HERE — READ BEFORE CHANGING.
 *
 *   • The v3.0 PDF's §8 request table marks FIVE fields Mandatory:
 *     transactionId, amount, transactionType, transactionDate, accountNo.
 *   • The official Postman collection's working "wallet Requery" example sends
 *     ONLY `{ "transactionId": "20240825124530001" }`.
 *
 * The collection is executable and is what 9PSB's own team runs, so
 * `transactionId` alone is proven sufficient. We therefore send the extra
 * PDF-mandated fields when the caller has them (harmless if ignored, correct if
 * the PDF is right) but NEVER require them — requiring them would break TSQ for
 * every caller that only holds a reference.
 *
 * This matters because TSQ is the ONLY way to resolve the ambiguous
 * wallet-to-other-bank codes (09, 96, 97, 98, 99, 68). The PDF's own
 * "Action / Treatment" column says for each: "TSQ required which can return 00,
 * if not reversal can only happen by settlement after reconciliation." A TSQ
 * that refuses to run leaves those transfers permanently unresolvable, with the
 * user already debited.
 */
export interface WalletRequeryParams {
  /** Our transaction reference (same value sent as transaction.reference). */
  transactionId:    string;
  /** Optional extras — sent only when supplied. See the note above. */
  amount?:          number;
  transactionType?: string;
  /** `yyyy-MM-dd`, matching §7's fromDate/toDate, the only dated format the PDF pins down. */
  transactionDate?: string;
  accountNo?:       string;
}

export const PSB_TXN_TYPE_OTHER_BANKS = "OTHER_BANKS";

/**
 * Format a Date (or ISO string) as the `yyyy-MM-dd` TSQ/statement format,
 * **in West Africa Time** — not UTC.
 *
 * This used to be `d.toISOString().slice(0, 10)`, which is the UTC calendar day.
 * WAT is UTC+1, so every transaction between 00:00 and 00:59 WAT was dated to
 * the PREVIOUS day, and §7 statement ranges silently lost their first hour.
 *
 * The date is not cosmetic here: it is one of §8's fields for locating a
 * transaction during a TSQ, and TSQ is the only way to resolve the ambiguous
 * response codes. A date that is a day off asks 9PSB about a day on which the
 * transfer does not exist — which reads as "not found" rather than as an error,
 * so the transfer stays unresolved with the customer already debited.
 *
 * 9PSB are a Nigerian bank, so their transaction dates are WAT by definition.
 * Nigeria has no DST and has been fixed at UTC+1 for decades, but this asks the
 * timezone database for Africa/Lagos rather than hardcoding +1, so it stays
 * correct if that ever stops being true. `formatToParts` avoids depending on any
 * locale's field order or separators.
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
  // Accept a bare reference too — that's exactly what the Postman collection
  // sends, and several call sites legitimately only hold a reference.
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
   * Deliberately NOT `Math.round(params.amount)`. Rounding would send 9PSB an
   * amount that differs from the transaction we are asking about, and `amount`
   * here is a MATCHING field — a mismatch does not error, it just fails to find
   * the transaction, which is indistinguishable from "no such transfer". Quietly
   * altering a financial figure to satisfy a type is the worst of both worlds.
   *
   * So: send it when it genuinely is an integer, and omit it otherwise. Omitting
   * is safe because `amount` is optional in practice — 9PSB's own Postman
   * collection requeries with `transactionId` alone — so a fractional amount
   * degrades to the proven minimal TSQ instead of to a lookup that silently
   * matches nothing.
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
   * `answerIncludesFailure`: a TSQ that answers "FAILED" has answered. See the
   * throw site in waasRequest — this flag exists for this call and no other.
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

/**
 * Returns the raw fetch response so the caller can pipe the multipart body.
 *
 * The `/waas` prefix is REQUIRED here, and was missing.
 *
 * In 9PSB's collection this endpoint is `{{baseUrl}}/wallet_upgrade_file_upload`
 * and the JSON upgrade is `{{baseUrl}}/api/v1/wallet_upgrade` — the same
 * `{{baseUrl}}`. Since reaching the latter demonstrably needs `${host}/waas/...`
 * (that is what every `waasRequest` call site does, after they all 404'd without
 * it), `{{baseUrl}}` includes `/waas`, and so this path needs it too. It was the
 * only endpoint in the module composing a bare `${psbBaseUrl()}/...`, so it would
 * have 404'd — silently, because Tier 3 multipart upload is a rarely-walked path.
 *
 * Derived from the committed collection (docs/9psb-waas.postman.json), not guessed.
 */
export async function walletUpgradeFileUploadRaw(formData: FormData): Promise<Response> {
  const token = await getToken();
  return fetch(`${psbBaseUrl()}/waas/wallet_upgrade_file_upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    // Do NOT set Content-Type — the browser/node sets it with the boundary
    body: formData as any,
    signal: AbortSignal.timeout(WAAS_UPLOAD_TIMEOUT_MS),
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
  return fetch(`${psbBaseUrl()}/waas/api/v1/walletUpgrade-tier3-multipart`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: formData as any,
    signal: AbortSignal.timeout(WAAS_UPLOAD_TIMEOUT_MS),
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

/**
 * The bank list, cached for a day.
 *
 * ## Why an empty result is never cached
 *
 * This used to cache unconditionally, and the parse above deliberately tolerates an
 * unrecognised response shape by falling back to `[]`. Those two together meant a single
 * unparseable or degraded reply from 9PSB pinned an EMPTY bank list for twenty-four hours.
 *
 * The route served that as `200 []`, so the customer got a bank-transfer screen with an empty
 * "Choose bank" dropdown and no error anywhere — nothing to retry, nothing to report, and a
 * whole day before it could recover on its own. A caller cannot tell "9PSB has no banks" from
 * "we could not read the answer", so the empty list must not become the cached truth.
 *
 * 9PSB always has banks. An empty list is therefore a failure to read one, and it is treated as
 * a cache miss: the value is returned to the caller (which decides how to report it) but the
 * next request tries the provider again rather than being answered from a bad cache.
 *
 * Note this does NOT swallow the problem — it makes it transient instead of sticky, and logs it
 * so a persistent shape change is visible rather than showing up as an empty dropdown.
 */
/**
 * Turn 9PSB's `get_banks` body into bank records, dropping anything unusable.
 *
 * Exported for testing without the network or a WAAS token: this is the step that decides
 * whether the customer sees a populated dropdown, and it is the step that silently produced an
 * empty one. `9PSB wraps the list in `data.bankList[]`, but a bare array is also accepted
 * because that is what the sandbox has returned at least once.
 *
 * An entry missing either a name or a code is dropped rather than rendered: a dropdown row with
 * no label, or one that cannot be submitted, is worse than a shorter list.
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

/** Whether a bank list is currently cached — for tests asserting the no-empty-cache rule. */
export function banksAreCached(): boolean {
  return banksCache !== null && Date.now() < banksCache.expiresAt;
}

export async function getBanks(forceRefresh = false): Promise<Psb9Bank[]> {
  if (!forceRefresh && banksCache && Date.now() < banksCache.expiresAt) return banksCache.data;

  const res = await waasRequest("GET", "/api/v1/get_banks");
  const raw = res.data;
  const banks = parseBankList(raw);

  if (banks.length === 0) {
    // Named keys only — the body may carry account identifiers, and this is enough to
    // recognise a shape change.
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

// ─────────────────────────────────────────────────────────────────────────────
// 21. CHANGE WALLET STATUS  POST /api/v1/change_wallet_status
//    §13 documents exactly two accepted values: "ACTIVE" or "SUSPENDED".
//    The previous comment claimed INACTIVE/FREEZE/DORMANT were also valid —
//    they are not in the doc, so the type below is narrowed to what's specified.
// ─────────────────────────────────────────────────────────────────────────────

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

// ─────────────────────────────────────────────────────────────────────────────
// 22/23. IDENTITY VERIFICATION
// ─────────────────────────────────────────────────────────────────────────────
// RESTORED 2026-08-12 after being wrongly deleted.
//
// These endpoints ARE real. They are absent from the v3.0 PDF's numbered
// sections, which led to the incorrect conclusion that they were fabricated —
// but they are present in the official Postman collection
// ("WALLET AS A SERVICE - BUEZ Final", folder WALLET) with 8 and 4 saved
// example responses respectively. The PDF repeatedly defers to that collection
// ("See POSTMAN collection for more details"), so the collection is the
// authoritative contract where the two disagree.
//
//   POST /api/v1/identity/initiate    — type: "OTP" | "FACIAL"
//   POST /api/v1/identity/verify-otp  — completes the OTP path
//
// Verified flow, from the collection's own saved responses:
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
// PENDING therefore genuinely means "OTP dispatched, identity NOT yet proven".

export interface IdentityInitiateParams {
  transactionRef: string;
  bvn?:           string;
  nin?:           string;
  phoneNo:        string;
  type:           "OTP" | "FACIAL";
  image?:         string; // base64 — mandatory for FACIAL ("Image is required for FACIAL verification")
}

export interface IdentityData {
  validated:    boolean;
  identityNo:   string;
  type:         "BVN" | "NIN";
  firstName:    string;
  lastName:     string;
  middleName?:  string;
  /** Collection shows both "1997-05-05" (BVN) and "09-04-1989" (NIN) — do not assume one format. */
  dateOfBirth:  string;
  /** Collection shows both "Male" (BVN) and "m" (NIN) — normalise before use. */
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
     * Code 41 is an OTP-domain rejection. Treat it as a normal failed
     * verification so the API can return a safe 4xx; otherwise the generic
     * provider classifier rewrites "session not found" into the misleading
     * internal message "completeIdentityOtp not found".
     *
     * NOTE, WaaS v3.1: 41 appears in NEITHER documented response-code table —
     * not the debit/credit set (00, 42, 51, 93, 94, 95, 96, 97, 99) nor the
     * wallet-to-other-banks set. So this branch is derived from observed sandbox
     * behaviour, not from the specification, and 9PSB should be asked to document
     * it. Keeping the observation recorded here is what stops someone "tidying up"
     * a branch that has no reference to point at.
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


// ─────────────────────────────────────────────────────────────────────────────
// CORPORATE ACCOUNTS  (WaaS §CORPORATE)
//
// Three operations, taken verbatim from 9PSB's own Postman collection
// (attached_assets/WALLET_AS_A_SERVICE_-_July2027.postman_collection):
//
//   POST /api/v1/corporates/submit    multipart/form-data
//   POST /api/v1/corporates/update    multipart/form-data
//   GET  /api/v1/corporates/status?tin=<tin>
//
// plus an inbound webhook delivered to our own URL with `?event=corporate-account`.
//
// Nothing here is invented. The field names below are exactly the formdata keys in
// their collection, INCLUDING the bracketed array notation
// (`directors[0].firstName`, `accountSignatories[0].idCardFront`) — those are wire
// field names, not a JSON structure, and flattening them differently is the kind of
// mismatch that produces 9PSB's generic "Validation failed" with no field named.
//
// ⚠️  DOCUMENTATION INCONSISTENCY TO RAISE WITH 9PSB: their ID-type table lists
// `CEPARC` while the sample payload uses `CERPAC`. CERPAC (Combined Expatriate
// Residence Permit and Aliens Card) is the real document, so `CERPAC` is almost
// certainly correct and `CEPARC` a transposition — but we do not guess on a
// provider contract, so both are accepted locally and the value is passed through
// unchanged for them to validate.
// ─────────────────────────────────────────────────────────────────────────────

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
 * Both spellings of the residence-permit card are accepted because their own
 * documentation disagrees with itself — see the note above. We validate that the
 * value is one of the documented options and otherwise pass it through untouched
 * rather than silently rewriting what an operator entered.
 */
export const CORPORATE_ID_TYPES = [
  "NIN", "DRIVERS_LICENSE", "VOTERS_CARD", "INTERNATIONAL_PASSPORT",
  "CERPAC", "CEPARC",
] as const;

function appendFile(fd: FormData, key: string, value: Buffer | string | undefined): void {
  if (value === undefined || value === null) return;
  if (typeof value === "string") {
    // Already base64/text — 9PSB's JSON variants take base64, and their multipart
    // form accepts a text part for the same field.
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

/** POST /api/v1/corporates/submit — returns the raw response for the caller to read. */
export async function corporateSubmitRaw(p: CorporateSubmitParams): Promise<Response> {
  const token = await getToken();
  return fetch(`${psbBaseUrl()}/waas/api/v1/corporates/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    // No Content-Type — the runtime sets it with the multipart boundary.
    body: buildCorporateFormData(p) as any,
    signal: AbortSignal.timeout(WAAS_UPLOAD_TIMEOUT_MS),
  });
}

/** POST /api/v1/corporates/update — same body shape, for correcting a submission. */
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
 * Keyed on the TIN, which is why the TIN is mandatory on our own application
 * record — without it there is no way to ask 9PSB what happened.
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


// ─────────────────────────────────────────────────────────────────────────────
// QR CODES  (WaaS §QR)
//
// Six endpoints, taken verbatim from 9PSB's own Postman collection (mirrored in
// docs/9psb-waas.postman.json):
//
//   POST /api/v1/qr/merchant         register a merchant, get a merchantNo
//   POST /api/v1/qr/fixed            reusable code (a shopfront code)
//   POST /api/v1/qr/dynamic          single-order code for one specific amount
//   GET  /api/v1/qr/properties       decode a codeUrl back into its fields
//   POST /api/v1/qr/bulk-merchants   many merchants at once
//   POST /api/v1/qr/bulk-fixed       many fixed codes under one merchant
//
// ── FOUR THINGS TO UNDERSTAND BEFORE TOUCHING THIS ──────────────────────────
//
// 1. `codeUrl` IS NOT AN IMAGE. It is the EMVCo/NIBSS TLV payload string, e.g.
//    "0002010102111531**999166**...5916Indaboski Agency6007Nigeria63041F92".
//    9PSB never return a picture. Rendering it into something scannable is the
//    client's job. Do not add an `imageUrl` field hoping one appears.
//
// 2. THIS IS AN ACCEPTANCE PRODUCT, NOT A PAYMENT ONE. Every endpoint here
//    CREATES codes that other people scan in order to pay a merchant. There is
//    NO endpoint anywhere in the collection that settles a QR code we have
//    scanned — no "pay this codeUrl", no debit leg. So PulsePay can be paid by
//    QR; it cannot yet pay a third-party NIBSS QR through 9PSB. Anything that
//    claims otherwise would be invented. `getQrCodeProperties` decodes a code,
//    which is enough to identify one of OUR OWN merchants and settle over our
//    internal wallet rails, and that is the honest limit of it.
//
// 3. A "00" RESPONSE DOES NOT MEAN IT WORKED. This is not speculation — it is
//    9PSB's own documented example for bulk-merchants:
//
//      { "status": "SUCCESS", "responseCode": "00",
//        "message": "0 of 2 merchants created",
//        "data": { "successful": [], "failed": [ {...}, {...} ] } }
//
//    `waasRequest` treats responseCode "00" as success and therefore does NOT
//    throw here. A client that reports "2 merchants created" off the back of
//    that response would be lying. The bulk functions below return the
//    successful/failed split and REFUSE to summarise it as a boolean. This is
//    the same class of defect as the disbursement response-code bug: trusting a
//    top-level code when the real outcome is inside the payload.
//
// 4. DO NOT TRUST ECHOED REQUEST FIELDS. In 9PSB's own dynamic-QR example the
//    request sends reference "EXAMPLE-REQUEST-REF" and email "merchant@example.invalid",
//    and the response comes back with a different reference and email
//    "different-merchant@example.invalid" — neither matches what was sent. Whether that is
//    a documentation slip or real provider behaviour, the safe rule is the same:
//    OUR reference is the source of truth for correlating a code to our own
//    records, and theirs is recorded alongside it, never instead of it.
// ─────────────────────────────────────────────────────────────────────────────

/** Digits only, exactly 10 — a 9PSB/NUBAN wallet account number. */
const QR_ACCOUNT_NO_RE = /^\d{10}$/;

export interface QrMerchantParams {
  name: string;
  email: string;
  address: string;
  /** Tax Identification Number. 9PSB key merchant identity on this. */
  tin: string;
  /** The 9PSB wallet NUBAN that QR settlements should land in. */
  accountNo: string;
  /**
   * Who absorbs the NIBSS QR fee.
   *
   * Deliberately NOT optional. This is a commercial decision with a visible
   * consequence either way — if the merchant bears it they receive less than
   * the sticker price, and if the customer bears it they are asked for more
   * than the price on the label. Defaulting it silently would bury that choice
   * in a library. Callers must state it.
   */
  merchantBearsFee: boolean;
}

export interface QrMerchantResult {
  /** 9PSB's merchant identifier, e.g. "M0000033800". Required — see below. */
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
 * Throws when 9PSB return a success envelope with no `merchantNo`. That is not
 * defensive noise: `merchantNo` is the only handle by which any later code can
 * be issued, so a "successful" registration without one is an unusable record
 * that would fail confusingly at the next step instead of here.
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
    // Read back what 9PSB actually recorded, not what we asked for — if they
    // ignored the flag, the merchant needs to know who is really paying the fee.
    merchantBearsFee: d.merchantBearsFee ?? p.merchantBearsFee,
    raw: res,
  };
}

export interface QrFixedParams {
  /** OUR reference. Source of truth for correlation — see note 4 above. */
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
  /** EMVCo TLV payload. NOT an image. */
  codeUrl: string;
  /** Whatever 9PSB echoed back. May not equal what we sent — see note 4. */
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
    // Absent on some shapes and explicitly null for non-fixed codes. Coerce to
    // null rather than 0 — "no amount set" and "zero naira" are different, and
    // a 0 would render as ₦0.00 on a payment screen.
    fixedAmount:       d.fixedAmount === undefined || d.fixedAmount === null ? null : Number(d.fixedAmount),
    orderNo:           d.orderNo ?? null,
    orderSn:           d.orderSn ?? null,
    createdAt:         d.createdAt ?? "",
    raw:               d,
  };
}

/** A code with no payload cannot be rendered or scanned — never return one. */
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
 * Create a reusable ("fixed") QR code — the shopfront code a merchant prints.
 *
 * Note the naming trap: "fixed" refers to the CODE being long-lived, not to the
 * amount. `isFixedAmount` is what pins the amount, and it is independent. A
 * fixed code with isFixedAmount false is the ordinary "scan and type what you
 * owe me" case.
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
 * This is the "request ₦X" case: the amount is baked into the payload, so the
 * payer cannot alter it. Requires a `subMerchantNo`, which only exists once a
 * fixed code has been created — dynamic codes hang off a fixed code's identity,
 * they are not standalone.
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
  /** null for a fixed code with no amount baked in — not 0. */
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
 * The encoding here is load-bearing, not hygiene. A real codeUrl embeds the
 * merchant's display name, and merchant names contain SPACES — 9PSB's own
 * example ends "...5916Indaboski Agency6007Nigeria63041F92". Interpolating that
 * into a query string raw produces an invalid URL, and the `**` sequences and
 * any future punctuation make it worse. encodeURIComponent is the whole reason
 * this function does not just build the URL inline at the call site.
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
 * ⚠ THE RETURN TYPE IS THE POINT. This deliberately does not return a boolean
 * or a plain array, because the endpoint's documented success response is:
 *
 *   responseCode "00", message "0 of 2 merchants created", data.failed = [2 items]
 *
 * Every merchant failed and the envelope still said 00. `waasRequest` will not
 * throw on that. Any caller that wants to know what happened is forced by this
 * signature to look at both lists, which is the only correct reading.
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
    // The documented body is a BARE JSON ARRAY, not an object wrapper.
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
 * 9PSB derive per-item references from the one we send by suffixing: the
 * documented response returns "2024090516420000" and "2024090516420000-1". So
 * the reference we send is a BATCH reference, and the per-code references are
 * theirs to mint. Callers must correlate by `subMerchantNo`, which is unique
 * per code, rather than assuming our reference maps 1:1 to a single code.
 *
 * Unlike the other creators this does not throw on a missing codeUrl, because a
 * batch can be partially good; entries without a payload are dropped from
 * `codes` and counted in `rejected` so the caller sees the shortfall.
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

  // The documented success payload for this one is an ARRAY at data, not an object.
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
