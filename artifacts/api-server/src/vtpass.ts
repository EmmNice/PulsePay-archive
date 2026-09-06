/**
 * VTpass HTTP client — airtime and data only.
 * ─────────────────────────────────────────────────────────────────────────────
 * Transport and classification. No wallet, no ledger, no refunds: `vtpass-bills.ts` owns all of
 * that. This file's job is to turn VTpass's answers into a verdict PulsePay can act on without
 * ever guessing.
 *
 * ── THE REQUEST ID IS NOT LIKE THE OTHER PROVIDERS' ──────────────────────────
 *
 * 9PSB and Flutterwave references are pure functions of `(kind, transactionId)` — `9PA000…042`,
 * `FWA42` — so any code, at any later time, can recompute the reference for a row and requery it.
 * The whole bill reconciler is built on that.
 *
 * VTpass forbids it. Their rule: `request_id` must be 12+ characters, the first 12 must be
 * numeric, and those 12 must be TODAY'S date and time as `YYYYMMDDHHII` in Africa/Lagos.
 * Response code `085` rejects a stale date outright. So:
 *
 *   - A reference recomputed tomorrow is a DIFFERENT string. Requerying with it returns `015`
 *     INVALID REQUEST ID — "we have never seen this" — which, read as a failure, would refund a
 *     vend that was delivered.
 *   - Re-paying with a freshly minted id is not a retry. VTpass deduplicates on `request_id`,
 *     so a new id is a NEW PURCHASE. This is the double-charge trap, and it is why
 *     `vtpass-bills.ts` writes the reference to the ledger BEFORE calling `pay`, and why its
 *     reconciler reads the stored string and never recomputes one.
 *
 * ── `code: "000"` DOES NOT MEAN SUCCESS ──────────────────────────────────────
 *
 * It means "processed — now go and read `content.transactions.status`", which is one of
 * `initiated`, `pending` or `delivered`. Only `delivered` is a vend. Treating `000` as success
 * would mark every pending top-up as complete and send the customer a receipt for airtime that
 * had not arrived.
 */

import { paymentConfig } from "./payment/config/PaymentConfig.js";

// ── Configuration ────────────────────────────────────────────────────────────

export const vtpassBaseUrl = () => paymentConfig.vtpass.baseUrl;
/** Call-time, not import-time, so a test can set credentials after this module loads. */
export const vtpassConfigured = () => paymentConfig.vtpass.enabled;
export const vtpassSandboxMode = () => !paymentConfig.vtpass.isLive;

/**
 * One deadline per call.
 *
 * ── THE SANDBOX DEADLINE IS LONGER, NOT SHORTER — MEASURED, NOT ASSUMED ──────
 *
 * This started at 15s, copying the reasoning `psb-vas.ts` documents at length: a flaky test host
 * does not answer slowly, it does not answer at all, so patience only buys a longer hang. That is
 * true of 9PSB's sandbox. It is **demonstrably false** of VTpass's.
 *
 * Measured against their sandbox: a genuine `016 TRANSACTION FAILED` for a declined airtime vend
 * takes **22.6 seconds** to arrive. It arrives correctly and completely — it is simply slow. At a
 * 15-second deadline every failed vend was therefore aborted as a timeout, classified INDETERMINATE
 * and parked as `processing` to wait for the reconciler, instead of being refunded immediately on a
 * verdict the provider had actually given.
 *
 * Never WRONG — an aborted call is genuinely indeterminate and parking it is the safe answer — but
 * it made the immediate-refund path unreachable in sandbox, so the one branch most worth testing
 * could not be tested. And 22.6s against a 30s production deadline is uncomfortably little
 * headroom for the same branch in live.
 *
 * So: 45s in sandbox, above the observed worst case with margin. Live keeps the shared
 * `PAYMENT_REQUEST_TIMEOUT_MS`, and `VTPASS_LIVE_TIMEOUT_MS` can raise it independently if live
 * turns out to be as slow as sandbox.
 */
const TIMEOUT_LIVE_MS = Number.parseInt(
  process.env.VTPASS_LIVE_TIMEOUT_MS ?? process.env.PAYMENT_REQUEST_TIMEOUT_MS ?? "30000",
  10,
);
const TIMEOUT_SANDBOX_MS = Number.parseInt(process.env.VTPASS_SANDBOX_TIMEOUT_MS ?? "45000", 10);

export const vtpassTimeoutMs = () => (vtpassSandboxMode() ? TIMEOUT_SANDBOX_MS : TIMEOUT_LIVE_MS);

/** True when a thrown error was this module giving up on a silent provider. */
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

// ── The request id ───────────────────────────────────────────────────────────

/**
 * `YYYYMMDDHHII` for an instant, in Africa/Lagos.
 *
 * Built with `Intl` rather than by adding an hour to UTC. Lagos has never observed daylight
 * saving so the arithmetic would be correct today, but "correct because this jurisdiction has
 * never changed its clocks" is a fact about Nigeria, not a property of the code — and the failure
 * mode if it ever did change is that every vend is rejected with `085`.
 */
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
  // `hour12: false` can render midnight as "24" in some ICU versions; normalise it.
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}${get("month")}${get("day")}${hour}${get("minute")}`;
}

/**
 * The reference PulsePay sends to VTpass, and stores.
 *
 * Layout: `<YYYYMMDDHHII>VT<kind letter><zero-padded txId>`.
 *
 *   - The 12-character date prefix is VTpass's requirement, not a choice.
 *   - `VT` then makes the string recognisable as ours in a log or a dispute — the provider
 *     prefix that `9P…` and `FW…` put at the front has to live in the suffix here, because
 *     VTpass insists the first 12 characters be numeric.
 *   - The transaction id makes it traceable back to the ledger row by eye, which matters
 *     precisely because this reference CANNOT be recomputed from the row.
 */
export const VTPASS_KIND_LETTER = {
  airtime: "A",
  data: "D",
  electricity: "E",
  cable: "C",
} as const;
export type VtpassBillKind = keyof typeof VTPASS_KIND_LETTER;

export function vtpassRequestId(kind: VtpassBillKind, txId: number, now: Date = new Date()): string {
  const id = `${lagosStamp(now)}VT${VTPASS_KIND_LETTER[kind]}${String(txId).padStart(10, "0")}`;
  /*
   * Assert the provider's own rule here rather than discovering it as an `085` on a live vend.
   * A malformed id is rejected before it is written to the ledger, so it cannot become a stored
   * reference that requeries forever against a request VTpass never accepted.
   */
  if (id.length < 12 || !/^\d{12}/.test(id)) {
    throw new Error(`VTpass request_id must start with 12 digits, got "${id}"`);
  }
  return id;
}

/** Is this stored reference one of ours? Used to tell a VTpass row from a 9PSB or FW one. */
export function isVtpassRequestId(ref: string | null | undefined): boolean {
  return !!ref && /^\d{12}VT[ADEC]\d+$/.test(ref);
}

// ── Transport ────────────────────────────────────────────────────────────────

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

/**
 * `fetch` plus the body read, under ONE deadline that spans both.
 *
 * The timer covers the body deliberately: a host that sends headers and then stalls mid-body is
 * exactly the shape that produced the "airtime stuck on pending" incident on the 9PSB sandbox,
 * and clearing the timeout after the headers arrive would leave that case unbounded.
 *
 * Credentials are chosen by VERB, which is VTpass's own split: POST authenticates with
 * `secret-key`, GET with `public-key`. Getting this backwards returns `087 INVALID CREDENTIALS`,
 * so it is derived from the method rather than passed in by each caller.
 */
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
        /*
         * The credential pair is chosen by VERB, which is VTpass's own split and is confirmed by a
         * live matrix against both endpoints: GET authenticates with `public-key`, POST with
         * `secret-key`, and each rejects the other's key with 087. Getting it backwards is not a
         * subtle failure — nothing works.
         */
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
      /*
       * Unparseable body. Left as an empty envelope rather than thrown, so the caller's
       * classifier sees "no code" and returns INDETERMINATE. VTpass's sandbox has a magic phone
       * number specifically for this ("Unexpected Response"), and the wrong reaction to a reply
       * we cannot read is to conclude the vend failed.
       */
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
      // Tagged so `isVtpassTimeout` can recognise it — a timeout says NOTHING about whether the
      // vend landed, and must never be read as a failure.
      (e as any).code = "ETIMEDOUT";
      throw e;
    }
    throw new VtpassError(`VTpass ${label} failed: ${String(err?.message ?? err)}`, null, null);
  } finally {
    clearTimeout(timer);
  }
}

// ── Verdict classification ───────────────────────────────────────────────────

/**
 * What PulsePay is allowed to conclude from a VTpass reply.
 *
 *   DELIVERED     — the service reached the customer. Commit.
 *   FAILED        — VTpass states a verdict: nothing was vended. Safe to refund NOW.
 *   NO_ATTEMPT    — the request was REJECTED before any vend was attempted (bad credentials,
 *                   empty VTpass wallet, product not whitelisted). Nothing happened here, so the
 *                   provider chain may safely try the next provider.
 *   INDETERMINATE — we do not know. NEVER refund, NEVER re-pay. Park it and requery.
 */
export type VtpassVerdict = "DELIVERED" | "FAILED" | "NO_ATTEMPT" | "INDETERMINATE";

/**
 * Codes where VTpass has rejected the request outright, so no vend was attempted.
 *
 * Each one is a claim that the money did not move, and the claim is what licenses the provider
 * chain to fall back. Read them individually before adding to this list:
 *
 *   010 variation code does not exist      → our product map is wrong; request rejected
 *   011 invalid arguments                  → our payload is wrong; request rejected
 *   012 product does not exist             → our product map is wrong; request rejected
 *   018 LOW WALLET BALANCE                 → VTpass could not fund the vend, so it did not make it
 *   021/022/024 account locked/suspended/inactive → our VTpass account cannot transact
 *   023 API access not enabled             → our account cannot use the API at all
 *   027 IP not whitelisted                 → refused at the edge
 *   028 product not whitelisted            → refused before the biller
 *   034/035 service suspended/inactive     → VTpass has that product turned off
 *   085 improper request id                → rejected on validation, before any vend
 *   087 invalid credentials                → never authenticated
 */
const NO_ATTEMPT_CODES = new Set([
  "010", "011", "012", "018", "021", "022", "023", "024", "027", "028", "034", "035", "085", "087",
]);

/**
 * Codes where VTpass states the transaction did not succeed AND we were not left in doubt.
 *
 *   016 transaction failed
 *   091 transaction not processed — the doc explicitly says "you will not be charged"
 *   040 transaction reversal — VTpass reversed it to our wallet, so nothing is outstanding
 *   013/017 below/above the amount allowed for the product
 *   031/032 below/above the quantity allowed
 */
const FAILED_CODES = new Set(["013", "016", "017", "031", "032", "040", "091"]);

/**
 * Codes that mean "ask again later", and MUST NOT be read as failure.
 *
 * This set is the whole point of the classifier, and the user brief called out four of them by
 * number. Each would cause real damage if mistaken for a failure:
 *
 *   099 transaction is processing         → refunding now risks paying for delivered airtime
 *   014 request id already exists         → this is VTpass's OWN duplicate guard doing its job.
 *                                           It means a previous attempt with this exact id was
 *                                           accepted. Requery it; re-paying under a new id
 *                                           would be a second purchase.
 *   019 likely duplicate transaction      → same service and biller within 30 seconds. VTpass is
 *                                           refusing to double-charge us. Requery.
 *   089 previous request still processing → back off and requery.
 *   001 transaction query                 → a status envelope; the answer is in `content`.
 *   030 biller not reachable              → VTpass could not reach the biller, but does not say
 *                                           whether it had already committed. Do not guess.
 *   044 transaction resolved              → "contact us for more info" is not a verdict.
 *   083 system error                      → says nothing about the vend.
 *   015 invalid request id                → on a REQUERY this means VTpass has no record of the
 *                                           reference. That is ambiguous by construction, and
 *                                           `vtpass-bills.ts` handles it explicitly rather than
 *                                           letting it look like a failure.
 */
const INDETERMINATE_CODES = new Set(["001", "015", "019", "014", "030", "044", "083", "089", "099"]);

/** `content.transactions.status` — only `delivered` is a vend. */
export function transactionStatusOf(envelope: unknown): string | null {
  const s = (envelope as VtpassEnvelope)?.content?.transactions?.["status"];
  return typeof s === "string" ? s.trim().toLowerCase() : null;
}

export function vtpassCodeOf(envelope: unknown): string | null {
  const c = (envelope as VtpassEnvelope)?.code;
  return typeof c === "string" ? c.trim() : typeof c === "number" ? String(c) : null;
}

/**
 * Turn one reply into a verdict.
 *
 * Deliberately total: an unrecognised code, a missing code and an unreadable body all land on
 * INDETERMINATE. The default for "I do not understand this answer" has to be "do not touch the
 * customer's money", because the alternative defaults are a wrong refund or a double charge.
 */
export function classifyVtpass(input: {
  httpStatus?: number | null;
  envelope?: unknown;
}): { verdict: VtpassVerdict; code: string | null; status: string | null; reason: string } {
  const code = vtpassCodeOf(input.envelope);
  const status = transactionStatusOf(input.envelope);

  if (code === "000") {
    /*
     * Processed — the verdict lives in the nested status, not in the code. `initiated` and
     * `pending` are explicitly NOT successes; the doc says to requery for a final status.
     */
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

  /*
   * A 401/403 with no usable code is an authentication or whitelisting problem, so nothing was
   * vended. Any other HTTP status with no code we can read is genuinely unknown.
   */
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

/**
 * The real cost of a vend, from VTpass's own numbers.
 *
 * `amount` is the face value delivered, `commission` is what VTpass pays us, and `total_amount`
 * is what our prepaid VTpass wallet was actually debited. That last figure is the only true
 * wholesale cost in the whole bill pipeline — every other provider leaves it to be estimated.
 */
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
  // No total_amount means no cost fact worth recording. Returning null keeps a guess out of the
  // revenue table, which is the one place an invented number would look authoritative.
  if (totalCharged === null) return null;
  const commission = num(t["commission"]) ?? 0;
  const details = t["commission_details"] as Record<string, unknown> | undefined;
  const rate = typeof details?.["rate"] === "string" ? (details["rate"] as string) : null;
  return { faceValue: faceValue ?? 0, commission, totalCharged, rate };
}

// ── Operations ───────────────────────────────────────────────────────────────

export interface VtpassPayInput {
  requestId: string;
  serviceID: string;
  amount?: number;
  /** The recipient MSISDN. Always required — VTpass sends the receipt here. */
  phone: string;
  /** The thing being topped up: data MSISDN, meter number, smartcard number, broadband id. */
  billersCode?: string;
  /** The plan / bouquet / meter-type code from GET /api/service-variations. */
  variationCode?: string;
  /**
   * TV only: `change` for a new or different bouquet, `renew` to repeat the current one.
   *
   * VTpass treats these as different products. A renewal may be cheaper than the list price
   * ("according to the discretion of DSTV"), and a `change` sent for what the customer asked to
   * renew would charge the full price for something they already had.
   */
  subscriptionType?: "change" | "renew";
  /** TV only: number of months. */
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

/** POST /api/pay. Vends. Never call this twice with different request ids for one ledger row. */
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
  /*
   * `amount` is sent whenever the CALLER supplies one, and the caller decides.
   *
   * Whether an amount belongs in the request is a per-product judgement this transport layer has no
   * business making. A data bundle or a TV bouquet is priced by its `variation_code` and VTpass
   * ignores any amount sent alongside it — but ELECTRICITY also uses `variation_code`, there for the
   * meter type (`prepaid`/`postpaid`), and its amount is free-form and mandatory. A rule like
   * "omit the amount when there is a variation code" would therefore vend electricity for nothing.
   * `vtpass-bills.ts` passes an amount exactly when the product needs one.
   */
  if (typeof input.amount === "number") body.amount = input.amount;

  const { httpStatus, envelope } = await vtpassFetch("/api/pay", "POST", body, `pay ${input.serviceID}`);
  return toReply(httpStatus, envelope);
}

/**
 * POST /api/merchant-verify — confirm a meter, smartcard or broadband account holder.
 *
 * READ-ONLY: it looks a customer up, it vends nothing. Exposed here as transport only; the outcome
 * vocabulary and the never-throw contract live in `billers/vtpassCatalogue.ts`, because "is this
 * meter valid?" is a domain question and this file only moves bytes.
 */
export async function merchantVerify(input: {
  serviceID: string;
  billersCode: string;
  /** Electricity: `prepaid` | `postpaid`. Omitted for TV. */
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

/**
 * The prepaid-electricity token, when there is one.
 *
 * VTpass returns it in `purchased_code` — the same field is an empty string for airtime, data and
 * TV. A prepaid electricity vend whose token we drop is a vend the customer cannot use, so this is
 * read on every settle path, not just the happy one.
 */
export function purchasedTokenOf(envelope: unknown): string | null {
  const e = envelope as VtpassEnvelope | null;
  const raw =
    e?.purchased_code ??
    (e?.content?.transactions as Record<string, unknown> | undefined)?.["purchased_code"];
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return null;
  // VTpass prefixes the token with a label on some discos, e.g. "Token : 1234-5678-…".
  return s.replace(/^token\s*:\s*/i, "").trim() || null;
}

/** POST /api/requery. Read-only: it reports, it never vends. */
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

/** GET /api/service-variations — the plan catalogue, for building the product map. */
export async function serviceVariations(serviceID: string): Promise<VtpassVariation[]> {
  const { envelope } = await vtpassFetch(
    `/api/service-variations?serviceID=${encodeURIComponent(serviceID)}`,
    "GET",
    null,
    `variations ${serviceID}`,
  );
  const content = (envelope as VtpassEnvelope)?.content as Record<string, unknown> | undefined;
  /*
   * Their payload carries the list twice, under `variations` and a misspelled `varations`. Both
   * are read so a future correction of the typo on their side does not empty our catalogue.
   */
  const list = (content?.["variations"] ?? content?.["varations"]) as unknown;
  return Array.isArray(list) ? (list as VtpassVariation[]) : [];
}

/**
 * GET /api/balance — our prepaid balance.
 *
 * Worth its own call because VTpass is prepaid and code `018` takes the entire provider offline
 * the moment the float runs out. Readiness alarms on it so that happens as a warning rather than
 * as a customer's failed top-up.
 */
export async function walletBalance(): Promise<number | null> {
  /*
   * A plain GET, so `api-key` + `public-key` — VTpass's documented split, which a live credential
   * matrix confirms is universal:
   *
   *   GET  /api/balance  + public-key → authenticated;  + secret-key → 087
   *   POST /api/requery  + secret-key → authenticated;  + public-key → 087
   *
   * ── A MISDIAGNOSIS WORTH RECORDING ─────────────────────────────────────────
   *
   * This briefly sent the SECRET key instead, on the strength of the rejection SHAPE differing by
   * header: with `public-key` the sandbox answered a bare `"Invalid Credentials."` string, and
   * without it a `{"code":"087"}` envelope. That looked like evidence that this endpoint refused the
   * public key at a middleware layer.
   *
   * It was not. The key pair being tested was simply dead, and the two shapes were noise from an
   * invalid credential taking different paths — not a statement about which header belongs where.
   * With a VALID pair the documented rule holds exactly. Inferring an API's auth rules from the
   * error messages of broken credentials is the mistake; the fix is to get working credentials
   * first, which is what `scripts/src/vtpass-auth-check.ts` now exists to do in five seconds.
   */
  const { envelope } = await vtpassFetch("/api/balance", "GET", null, "balance");
  const contents = (envelope as VtpassEnvelope)?.["contents"] as Record<string, unknown> | undefined;
  const raw =
    contents?.["balance"] ??
    ((envelope as VtpassEnvelope)?.content as Record<string, unknown> | undefined)?.["balance"] ??
    (envelope as VtpassEnvelope)?.["balance"];
  const n = typeof raw === "number" ? raw : Number.parseFloat(String(raw ?? ""));
  return Number.isFinite(n) ? n : null;
}
