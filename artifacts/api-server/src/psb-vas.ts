import { lazyProviderBaseUrl, looksLikeSandboxUrl } from "./env";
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

// Same sandbox-fallback hazard as psb-waas.ts: a missing variable in production
// would have pointed bill payments at a test host that answers like the live one.
const psbVasBaseUrl = lazyProviderBaseUrl(
  "PSB_VAS_BASE_URL",
  () => process.env.PSB_VAS_BASE_URL || process.env.PSB_BASE_URL,
  "http://102.216.128.75:9090",
);
const PSB_VAS_API_KEY = process.env.PSB_VAS_API_KEY;
const PSB_VAS_SECRET_KEY = process.env.PSB_VAS_SECRET_KEY;
// The 9PSB account to debit for topup/bills. Falls back to the shared WAAS
// operational account if a dedicated VAS debit account isn't configured.
/**
 * Trim surrounding whitespace from an account number read out of the environment.
 *
 * NODE_ENV on this deployment was once literally "production " — one trailing
 * space, invisible in the dashboard, which silently disabled the cookie Secure
 * flag, HSTS and the CORS allowlist. The same copy-paste artefact on a debit
 * account would send "1100011303 " to 9PSB and fail every single vend with an
 * opaque provider error, while a naive `!!value` check still reported it as
 * configured. Normalise on read, and surface the problem (see
 * psbVasDebitAccountIssue) rather than letting it fail at spend time.
 */
function normalizeAccountNumber(raw: string | undefined): string | undefined {
  const v = (raw ?? "").trim();
  return v === "" ? undefined : v;
}

const PSB_VAS_DEBIT_ACCOUNT =
  normalizeAccountNumber(process.env.PSB_VAS_DEBIT_ACCOUNT) ??
  normalizeAccountNumber(process.env.PSB_WAAS_DEBIT_ACCOUNT);

export const psbVasEnabled = !!(PSB_VAS_API_KEY && PSB_VAS_SECRET_KEY);

/**
 * A description of any problem with the configured debit account, or null when it
 * looks well-formed. Deliberately never includes the account number itself — the
 * diagnostics endpoint that surfaces this is unauthenticated.
 *
 * 9PSB account numbers are not all 10 digits (their own Postman collection uses
 * both `1100021246` and `10180006` as debit accounts), so an unusual length is
 * reported as a caution rather than treated as invalid. Non-digit characters,
 * however, are always wrong.
 */
export const psbVasDebitAccountIssue: string | null = (() => {
  const raw = process.env.PSB_VAS_DEBIT_ACCOUNT ?? process.env.PSB_WAAS_DEBIT_ACCOUNT;
  if (raw === undefined || raw.trim() === "") return null; // absent, not malformed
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

/** Refresh this far before actual expiry so an in-flight request cannot straddle it. */
const TOKEN_SAFETY_MARGIN_MS = 60_000;
/** Used only when neither the JWT nor expiresIn yields a usable lifetime. */
const TOKEN_FALLBACK_TTL_MS = 30 * 60_000;
/**
 * Above this, an `expiresIn` value cannot plausibly be seconds for an access
 * token (24h), so it is milliseconds. See the unit note in getToken().
 */
const EXPIRES_IN_SECONDS_CEILING = 86_400;

/**
 * Read the `exp` claim from the access token.
 *
 * This is the authoritative lifetime, and it sidesteps the unit ambiguity in
 * `expiresIn` entirely — JWT `exp` is always seconds since the epoch.
 * No signature verification: we are reading our own freshly-issued token to
 * decide when to refresh it, not trusting it for authorization.
 */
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

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * REQUEST TIMEOUTS — why this module needed them and `psb-waas.ts` already had them
 * ─────────────────────────────────────────────────────────────────────────────
 * There were none here. `psb-waas.ts` has wrapped every call in an `AbortController`
 * with a 30-second deadline since it was written; this file — which carries ALL of
 * airtime, data, electricity and cable — called `fetch` bare.
 *
 * That is the whole "airtime stuck on pending" bug. The sandbox at
 * `http://102.216.128.75:9090` frequently accepts the TCP connection and then never
 * answers. With no `signal`, `await fetch(...)` falls back to undici's implicit
 * limits — and the one that applies to an open-but-silent socket is
 * `headersTimeout`, which is **300 seconds**. Then:
 *
 *     deliverBill = 1 auth + 1 vend + up to 3 status polls
 *
 * so a single airtime purchase could occupy an Express handler for the better part
 * of twenty minutes, the customer's request never got a response, and the row sat
 * in `processing` because nothing had returned to move it.
 *
 * ── THE SANDBOX DEADLINE WAS SHORTER, AND THAT WAS MEASURABLY WRONG ─────────
 *
 * This used to read: "the sandbox does not answer slowly, it does not answer at all", and set a
 * single 12-second deadline for every call on that basis. The first half was true of the READ
 * endpoints when it was written. It is NOT true of the vend, and the difference was costing every
 * bill payment on the platform.
 *
 * Measured against `http://102.216.128.75:9090` with the production credentials, four consecutive
 * airtime vends:
 *
 *     18.95s   HTTP 200  responseCode 200  "Airtime topup successful"
 *     18.90s   HTTP 200  responseCode 200  "Airtime topup successful"
 *     20.63s   HTTP 200  responseCode 200  "Airtime topup successful"
 *     21.23s   HTTP 200  responseCode 200  "Airtime topup successful"
 *
 * Every one SUCCEEDED, and every one was aborted by our own 12-second deadline first. So we were
 * cancelling a request the provider then completed: the customer was debited, the airtime was
 * delivered, and the app was told the outcome was unknown. That is the worst available outcome —
 * strictly worse than either succeeding or failing — because it manufactures exactly the
 * "did it vend or not?" ambiguity that the refund logic and the reconciler exist to resolve, and it
 * does so on every single purchase.
 *
 * For contrast, on the same host and credentials: authenticate 0.43s, network lookup 0.75s, data
 * plans 0.89s, bills categories 0.33s, biller fields 0.35s, topup status 0.36s. The READS really do
 * answer in under a second, so a short deadline on those is still right — a silent read should fail
 * fast rather than hold a customer for half a minute.
 *
 * Hence a deadline PER OPERATION rather than one number for the host. Reads keep the tight bound
 * that turns a hang into a prompt failure; the vend gets a bound above the provider's measured
 * latency, so a successful vend is allowed to finish and be reported as the success it is.
 *
 * Gated on the HOST, never on `NODE_ENV` — this deployment runs `NODE_ENV=production`
 * against the sandbox IP, so `NODE_ENV` would be exactly the wrong signal. Same rule
 * `kyc/tier2Sandbox.ts` documents and follows.
 */
const VAS_TIMEOUT_PRODUCTION_MS = parseInt(process.env.PAYMENT_REQUEST_TIMEOUT_MS ?? "30000", 10);
const VAS_TIMEOUT_SANDBOX_MS = parseInt(process.env.PSB_VAS_SANDBOX_TIMEOUT_MS ?? "12000", 10);

/**
 * The deadline for a VEND — the calls that actually move money and take ~20s on the sandbox.
 *
 * 60 seconds by default, and the number is set by the SLOWEST product, not the average.
 *
 * The first version of this was 35s, chosen from the airtime measurements (18.9-21.2s). Then cable
 * was measured properly and a DStv vend that answered `200 "Payment Successful"` took **44.72s** —
 * on the same host, minutes after a 20.48s one. So the spread on `billspayment/pay` is roughly 20s to
 * 45s, and a 35s deadline would have gone on aborting successful DStv purchases exactly as 12s
 * aborted successful airtime.
 *
 * The lesson worth writing down: a deadline calibrated on the fastest product silently truncates the
 * slowest one, and the failure looks identical to a provider outage.
 *
 * 60s leaves ~15s of headroom over the worst case observed. The mobile client's own budget was raised
 * past this in the same change — see BILL_REQUEST_TIMEOUT_MS in the app — because a server deadline
 * above the client's is not a fix, it is the same abort moved to the other end of the wire.
 *
 * Production keeps `PAYMENT_REQUEST_TIMEOUT_MS`. 9PSB's live host is not this host and there is no
 * measurement for it, so nothing here presumes it is slow.
 */
const VAS_VEND_TIMEOUT_SANDBOX_MS = parseInt(
  process.env.PSB_VAS_SANDBOX_VEND_TIMEOUT_MS ?? "60000",
  10,
);

/**
 * Operations that vend. Everything else is a read.
 *
 * Matched on the PATH, so a new endpoint is a read by default. That is the safe direction: giving a
 * read the long deadline only wastes time on a hang, whereas giving a vend the short one aborts a
 * successful payment — which is the bug this list exists to prevent.
 */
const VEND_PATHS = [
  "/vas/api/v1/topup/airtime",
  "/vas/api/v1/topup/data",
  "/vas/api/v1/billspayment/pay",
] as const;

export function isVendPath(path: string): boolean {
  /*
   * Compared against the PATH ONLY, exactly — not `startsWith` on the whole string.
   *
   * `startsWith` was the first attempt and it classified `/vas/api/v1/topup/dataPlans` as a vend,
   * because that path begins with `/vas/api/v1/topup/data`. Caught by its own test. The effect would
   * have been mild — a read getting the longer deadline — but `dataPlans` is called during fraud
   * scoring on every data purchase, so a hung one would have held the customer for 35 seconds
   * instead of failing fast, which is the behaviour the short read deadline exists to give.
   *
   * The query string is stripped first because every real call carries one.
   */
  const pathname = String(path ?? "").split("?")[0];
  return (VEND_PATHS as readonly string[]).includes(pathname);
}

/**
 * The deadline for one VAS call, decided by which host we are talking to AND what the call does.
 */
export function vasTimeoutMs(path?: string): number {
  if (!looksLikeSandboxUrl(psbVasBaseUrl())) return VAS_TIMEOUT_PRODUCTION_MS;
  return path && isVendPath(path) ? VAS_VEND_TIMEOUT_SANDBOX_MS : VAS_TIMEOUT_SANDBOX_MS;
}

/** True when a thrown error was this module giving up on a silent provider. */
export function isVasTimeout(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: string }).code === "ETIMEDOUT";
}

/**
 * Whether VAS is pointed at a 9PSB test host.
 *
 * Exported so the reconciler can choose a policy that is only safe against a
 * sandbox. Keyed on the HOST — never `NODE_ENV`, which on this deployment reads
 * "production" while talking to the sandbox IP.
 */
export function vasSandboxMode(): boolean {
  return looksLikeSandboxUrl(psbVasBaseUrl());
}

/**
 * `fetch` plus the response body, under ONE deadline.
 *
 * The timer deliberately spans the body read as well as the headers. Clearing it as
 * soon as `fetch` resolves would leave `res.text()` unprotected, and a server that
 * sends headers and then stalls the body is precisely the failure this exists to
 * bound — the abort has to still be live for the read.
 *
 * Throws with `code = "ETIMEDOUT"` so callers can tell "the provider went quiet"
 * apart from "the provider declined", which is the distinction the refund decision
 * turns on.
 */
async function vasFetchText(
  url: string,
  init: RequestInit,
  label: string,
  /**
   * The VAS path, so the deadline can depend on whether this call vends.
   *
   * Passed separately from `url` rather than parsed back out of it: the base URL is operator
   * configuration and could contain anything, and a vend that got the read deadline because a path
   * check mis-parsed a host is the exact failure being fixed here.
   */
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
    /*
     * A connection-level failure is also terminal and also not a decline. Tagged the
     * same way so the caller's single `isVasTimeout` check covers "we never got an
     * answer" however the socket died.
     */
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

/**
 * In-flight auth de-duplication.
 *
 * Without this, a hanging `getToken()` hangs every concurrent VAS caller
 * independently — ten simultaneous airtime purchases opened ten auth requests to a
 * server that was already not answering one. Sharing the promise means a stalled
 * auth costs one timeout for everybody rather than one each.
 */
let inFlightAuth: Promise<string> | null = null;

async function getToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;
  if (!psbVasEnabled) throw new Error("9PSB VAS credentials not configured");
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

  // ── Token lifetime ────────────────────────────────────────────────────────
  // The UNIT OF `expiresIn` IS NOT STABLE, WHICH IS WHY THE JWT IS PREFERRED.
  //
  // This comment used to state flatly that `expiresIn` is milliseconds and the doc was wrong: the
  // response once sent 7200000 alongside a JWT whose claims spanned exactly 7200 seconds.
  //
  // Re-measured against the sandbox with the production credentials, the response now sends
  // `expiresIn: 7200` — SECONDS — with a JWT whose iat→exp is still exactly 7200s. So the field has
  // changed unit at least once, and neither the doc nor any single observation can be trusted for it.
  //
  // That is precisely why the JWT's own `exp` claim is read first: it is unambiguous by
  // specification. `expiresIn` is only a fallback, and `EXPIRES_IN_SECONDS_CEILING` below exists to
  // tell the two units apart rather than to encode a belief about which one is in use.
  //
  // Treating it as seconds and multiplying by 1000 cached the token for ~83 days
  // when it actually lived 2 hours: VAS worked for two hours after every restart
  // and then failed with 401 indefinitely, because the cache still believed the
  // token was valid. Airtime, data and bills would all have broken silently.
  //
  // Prefer the JWT's own `exp` claim, which has no unit ambiguity at all.
  let expiresAtMs = jwtExpiryMs(token);
  if (expiresAtMs === null) {
    const raw = Number(data?.data?.expiresIn);
    if (Number.isFinite(raw) && raw > 0) {
      expiresAtMs = Date.now() + (raw > EXPIRES_IN_SECONDS_CEILING ? raw : raw * 1000);
    } else {
      expiresAtMs = Date.now() + TOKEN_FALLBACK_TTL_MS;
    }
  }

  // Always keep a little caching even if the computed expiry is oddly close, so a
  // burst of calls cannot turn into a burst of auth requests.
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

  // Self-heal on an expired/rejected token: drop the cache and retry once.
  // A 401 means the request was never authenticated, so nothing happened on
  // 9PSB's side and replaying it cannot double-vend. This makes any future
  // mistake about token lifetime a one-request hiccup rather than an outage that
  // lasts until the next deploy.
  //
  // Deliberately still ONLY 401. A timeout is never retried here: a vend that
  // timed out may well have reached 9PSB, so replaying it could double-charge the
  // customer. Timeouts are resolved by requery (`pollTopupStatus`, and the
  // reconciler), which is safe because the reference is deterministic.
  if (res.status === 401 && !retried) {
    cachedToken = null;
    return vasRequest<T>(method, path, body, true);
  }

  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`9PSB VAS non-JSON: ${method} ${path} → ${text.slice(0, 300)}`); }

  /*
   * ── THE PROVIDER'S OWN RESPONSE CODE IS THE VERDICT ────────────────────────
   *
   * From the VAS doc's response-code table:
   *
   *   200 SUCCESSFUL      202 PENDING/IN PROGRESS   300 FAILED
   *   400 BAD REQUEST     401 UNAUTHORIZED          403 FORBIDDEN
   *   404 NOT FOUND       500 SERVER ERROR
   *
   * Note the HTTP status is NOT the verdict: the sandbox answers `HTTP 200` with
   * `{"status":"404","responseCode":"300"}` for a failed vend, and `HTTP 202` with
   * `responseCode: "400"` for a malformed one. Only `responseCode` can be trusted.
   *
   * This used to throw a bare `Error` here, which lost the code — and that loss is a
   * money bug, not untidiness. `deliverBill` could not tell "the provider says this
   * FAILED" from "we never heard back", so it treated both as *maybe in flight*,
   * marked the row `processing`, and told the customer their airtime "usually lands
   * within a minute". It had already definitively failed.
   *
   * The code is attached so the caller can decide between refunding now and waiting.
   */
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

/**
 * Response codes that mean the provider has REACHED A VERDICT: nothing was vended, or
 * it tried and failed. Safe — and correct — to refund immediately.
 *
 * `500` is deliberately absent. A server error may have been raised after the vend was
 * accepted downstream, so it belongs with timeouts: unknown, requery, do not assume.
 */
const DEFINITIVE_FAILURE_CODES = new Set(["300", "400", "401", "403", "404"]);

/**
 * Did the provider tell us, in terms, that this did not happen?
 *
 * Distinguishing this from silence is the whole point. A definitive failure should
 * refund the customer now; silence must not, because the vend may have landed.
 */
export function isVasDefinitiveFailure(err: unknown): boolean {
  const code = (err as { providerResponseCode?: string } | null)?.providerResponseCode;
  return typeof code === "string" && DEFINITIVE_FAILURE_CODES.has(code);
}

/**
 * Codes that mean the PROVIDER refused us, not that this customer's request was bad.
 *
 * `401 UNAUTHORIZED` and `403 FORBIDDEN` are rejections of the CALLER: bad or expired
 * credentials, a product this account is not permitted to sell, an unentitled endpoint.
 * They are decided before anything is vended, and — this is the part that matters for
 * routing — they are never customer-specific. Every request will be refused the same way
 * until somebody changes the configuration at the provider.
 *
 * That is the definition of `unconfigured`, not of a failed vend, so `psb-bills.ts` reports
 * these as `unconfigured` and the chain falls through to the next provider on the SAME
 * request. Treating them as a decline instead is what made a whole class of bills
 * unbuyable: each one was debited, refused, refunded, and the healthy provider next in the
 * chain was never asked, because `refunded` is deliberately terminal.
 *
 * `300 FAILED`, `400 BAD REQUEST` and `404 NOT FOUND` are NOT here on purpose. Those can
 * legitimately be about one customer's meter number, phone number or bouquet, so they stay
 * a decline-and-refund and only shun the provider after a run of them.
 */
const PROVIDER_FAULT_CODES = new Set(["401", "403"]);

/**
 * Did the provider refuse the CALLER rather than reject this particular request?
 *
 * Distinct from `isVasDefinitiveFailure`: both mean nothing was vended, but this one also
 * means nothing ever will be until the configuration changes, which makes it safe — and
 * correct — to hand the vend to the next provider instead of refunding.
 */
export function isVasProviderFault(err: unknown): boolean {
  const code = (err as { providerResponseCode?: string } | null)?.providerResponseCode;
  return typeof code === "string" && PROVIDER_FAULT_CODES.has(code);
}

/**
 * Did the provider reject the request because WE built it wrong?
 *
 * ## Why this has to be told apart from a bad meter number
 *
 * A `400` from 9PSB covers two completely different things. "Invalid Account number" is about the
 * customer: the meter does not exist, and telling them so is correct and useful. "itemId is required"
 * is about US: we left a mandatory field out, and the customer's meter was never even looked at.
 *
 * Both arrived as `isVasDefinitiveFailure`, so both were reported to the customer as
 * **"We could not find this meter number"** — a real meter, a working provider, and a warning that
 * their money could go astray, caused entirely by a field we forgot to send. Worse, `not_found` is an
 * ANSWER, so the verification chain stopped and the provider that could have confirmed the meter was
 * never asked.
 *
 * Matched on the message rather than the code because the code cannot distinguish them; 9PSB's
 * validator names the missing field ("itemId is required", "amount is required", "billerId is
 * required"), which is a far better signal than anything we could infer.
 *
 * Callers should treat this as `unsupported` / `unconfigured`: nothing was vended, nothing is known
 * about the customer, and the request must not be presented to them as their mistake.
 */
export function isVasMalformedRequest(err: unknown): boolean {
  const e = err as { providerResponseCode?: string; message?: string } | null;
  if (e?.providerResponseCode !== "400") return false;
  const message = String(e?.message ?? "");
  return /\bis required\b|required parameters?\b|missing (?:required )?(?:parameters?|fields?)/i.test(
    message,
  );
}

/** The provider's response code, for logs and for explaining a refund. */
export function vasResponseCode(err: unknown): string | null {
  return (err as { providerResponseCode?: string } | null)?.providerResponseCode ?? null;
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

/**
 * NOTE ON OPTIONALITY — taken from real responses in 9PSB's VAS Postman
 * collection, which differ from the doc's tables:
 *
 *   { "fieldName": "customerId", "fieldDescription": "Enter Meter number",
 *     "validation": "Y" }                                    ← no isSelectData, no items
 *   "items": [ { "itemId": "VT01", "itemName": "PREPAID" } ] ← no amount
 *
 * The doc lists `amount` on every Item and implies `isSelectData`/`items` are
 * always present. They are not: selection fields omit `amount` when the price is
 * user-entered, and non-selection fields omit the item machinery entirely.
 * Declaring them required would let TypeScript vouch for values that are
 * `undefined` at runtime.
 */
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
  /**
   * Some billers return an authoritative price from validation rather than
   * accepting a user-supplied amount — e.g. the collection's AWOOF example
   * responds with `"amount": "1000"`. Undocumented, but present, and preferring
   * the biller's own figure avoids paying an amount it did not agree to.
   */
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

/** Lightweight auth-only health check — safe to call anytime. */
export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  try {
    await getToken();
    return { ok: true, message: "9PSB VAS authentication succeeded" };
  } catch (e: any) {
    return { ok: false, message: e.message };
  }
}
