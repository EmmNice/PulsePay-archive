/**
 * SureGifts — gift-card vouchers. Transport and classification ONLY.
 *
 * No wallet, no ledger, no refunds, no persistence. This file speaks HTTP to one provider and turns
 * its replies into a verdict PulsePay is allowed to act on; `vouchers/` owns everything else. That
 * split is copied deliberately from `vtpass.ts`, and the reason is the same: the moment a provider
 * client can also move money, "did the vend land" and "was the customer charged" stop being separable
 * questions, and every later incident starts with somebody trying to tell them apart.
 *
 * ## The provider is never named to a customer
 *
 * This integration is a PURE WHITE LABEL. A customer buys a PulsePay gift card; the fulfilment house
 * is our operational detail. The name appears in this file, in config, in admin surfaces and in
 * `docs/` — and nowhere a customer can read, which `no-vendor-names-in-ui.test.ts` enforces across
 * both apps. Two practical consequences for anything built on top of this module:
 *
 *   · `data.orderNumber` is THEIR order id. It must never be shown to a customer or put in a
 *     transaction note. Our own `reference` is the customer-quotable one.
 *   · Voucher delivery must use the DOWNLOAD order shape (`createOrder`), never the recipients shape.
 *     Recipient orders are delivered by the provider's own templated email, from their domain, with
 *     their branding — which is the one thing a white label cannot do. `createOrder` returns the code
 *     to us and PulsePay delivers it. See `createOrder`'s docblock.
 *
 * ## Authentication
 *
 * `Authorization: Basic base64(PUBLIC_KEY:SECRET)` on every call — the public key is the username,
 * the secret is the password. Unlike VTpass there is no per-verb split, so the header is built once.
 *
 * There is also an **IP allowlist** on the provider's side that no amount of correct configuration
 * can satisfy from an unlisted egress address. It is the most likely cause of a blanket 401/403, so
 * `classifySuregifts` says so in the verdict reason rather than leaving an operator to guess.
 *
 * ## Voucher secrets
 *
 * A voucher `code` + `pin` is a bearer instrument: whoever holds the pair can spend the money. They
 * are treated here exactly as a card PAN is treated elsewhere — never logged, never included in an
 * error message, never returned by a diagnostic. `redactVoucher` exists so that the one place that
 * DOES want to log an order (the reconciler) cannot do it by accident.
 */

import { paymentConfig } from "./payment/config/PaymentConfig";

// ── Configuration ────────────────────────────────────────────────────────────

export const suregiftsBaseUrl = () => paymentConfig.suregifts.baseUrl;
/** Call-time, not import-time, so a test can set credentials after this module loads. */
export const suregiftsConfigured = () => paymentConfig.suregifts.enabled;
export const suregiftsSandboxMode = () => !paymentConfig.suregifts.isLive;

/**
 * One deadline per call, and it is the provider's own recommendation rather than a guess.
 *
 * Their integration guide asks for 10–30s with "shorter for GETs", so reads get 15s and writes 30s.
 * The asymmetry matters more than the numbers: a slow GET can be retried freely because it changes
 * nothing, whereas aborting a POST /v2/orders tells us nothing about whether an order was created —
 * so the write deadline is the generous one, and a timeout on it is INDETERMINATE, never a failure.
 *
 * Both are overridable because a deadline that cannot be raised without a deploy is a deadline that
 * will be raised by deleting the check.
 */
const TIMEOUT_READ_MS = Number.parseInt(process.env.SUREGIFTS_READ_TIMEOUT_MS ?? "15000", 10);
const TIMEOUT_WRITE_MS = Number.parseInt(
  process.env.SUREGIFTS_WRITE_TIMEOUT_MS ?? process.env.PAYMENT_REQUEST_TIMEOUT_MS ?? "30000",
  10,
);

export const suregiftsTimeoutMs = (method: "GET" | "POST") =>
  method === "POST" ? TIMEOUT_WRITE_MS : TIMEOUT_READ_MS;

/** True when a thrown error was this module giving up on a silent provider. */
export function isSuregiftsTimeout(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: string }).code === "ETIMEDOUT";
}

export class SuregiftsError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "SuregiftsError";
  }
}

// ── The order reference ──────────────────────────────────────────────────────

/**
 * Our own order reference — the string the provider echoes back and `GET /v2/orders/{reference}`
 * looks up.
 *
 * This is the single most important object in the integration, and the rule is taken straight from
 * the lesson recorded in `vtpass.ts`: mint it ONCE, persist it BEFORE the order call, and requery
 * with the stored string. Never recompute it. A reference that is derived at requery time from the
 * current clock, or from a row that has since been updated, is a reference that stops matching the
 * order it was supposed to find — and for a voucher that means paying twice for one gift card.
 *
 * `VCH-<txId>-<random>` rather than a bare transaction id:
 *   · the prefix makes it recognisable in the provider's dashboard without naming PulsePay's schema;
 *   · the transaction id makes it traceable back to one ledger row by eye, during an incident;
 *   · the random tail keeps it unique if a row is ever legitimately re-ordered against (a refunded
 *     first attempt followed by a second), because the provider treats `reference` as unique and
 *     would otherwise return the FIRST order's vouchers for the second attempt.
 *
 * The provider requires length ≥ 1 and says nothing else about the format, so this stays inside
 * `[A-Z0-9-]` to survive being pasted into a dashboard search box or a CSV.
 */
export function suregiftsOrderReference(transactionId: number, random = randomTail()): string {
  return `VCH-${transactionId}-${random}`;
}

function randomTail(): string {
  // Six base36 characters from crypto, uppercased. Not security-critical — uniqueness is the job —
  // but `Math.random` in a reference generator is the kind of thing that collides exactly once, in
  // production, at volume.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 6)
    .toUpperCase();
}

/** Structural check, so a stored reference can be validated before it is used to requery. */
export function isSuregiftsOrderReference(value: unknown): value is string {
  return typeof value === "string" && /^VCH-\d+-[A-Z0-9]{6}$/.test(value);
}

// ── Wire shapes ─────────────────────────────────────────────────────────────

/**
 * Every response is the same envelope: `{ data, statusCode, message }`, where `statusCode` is a
 * provider code as a STRING and `"00"` means success. Note it is not an HTTP status and not a
 * number — `00` would be `0` if anybody parsed it, which is why it is compared as a string
 * throughout.
 */
export interface SuregiftsEnvelope<T = unknown> {
  data?: T | null;
  statusCode?: string | null;
  message?: string | null;
  [k: string]: unknown;
}

/** One voucher as the DOWNLOAD order shape returns it. `code` and `pin` are the bearer secret. */
export interface SuregiftsVoucher {
  value?: number | null;
  serial?: number | string | null;
  code?: string | null;
  pin?: string | null;
  expiryDate?: string | null;
  /** Present on recipient orders only, which this integration does not use. */
  status?: string | null;
}

export interface SuregiftsOrder {
  /** THEIR order id. Operational only — never shown to a customer. */
  orderNumber?: string | null;
  /** OUR reference, echoed back. This is the one that is customer-quotable. */
  reference?: string | null;
  status?: string | null;
  vouchers?: SuregiftsVoucher[] | null;
}

/**
 * A catalogue entry, typed from the `GetProducts` OpenAPI definition.
 *
 * The value fields are the ones that matter operationally: ordering an amount the product does not
 * accept earns `statusCode` `10` (Invalid amount), and if that happens after a wallet debit it is a
 * refund and a support ticket for something we could have checked for free. See
 * `isAmountAllowedForProduct`.
 */
export interface SuregiftsProduct {
  /** The `productCode` an order is placed against, e.g. `SGF_4`. */
  code?: string | null;
  name?: string | null;
  imageUrl?: string | null;
  description?: string | null;
  /** ISO 4217. A product is not necessarily priced in naira. */
  currency?: string | null;
  minValue?: number | null;
  maxValue?: number | null;
  /** Fixed denominations. Documented as exclusive of `minValue`/`maxValue`. */
  denominations?: number[] | null;
  redemptionDetails?: string[] | null;
  /** ISO 3166-1 alpha-2 codes where the voucher can be redeemed. */
  countries?: string[] | null;
  stores?: string[] | null;
  categories?: string[] | null;
  /** How long the voucher lives. `type` is `DAY` | `MONTH` | `YEAR`. */
  validity?: { type?: string | null; value?: number | null } | null;
  [k: string]: unknown;
}

export interface SuregiftsWallet {
  balance?: number | null;
  currency?: string | null;
}

// ── Transport ───────────────────────────────────────────────────────────────

/**
 * `fetch` plus the body read, under ONE deadline that spans both.
 *
 * The timer covers the body deliberately, for the reason `vtpass.ts` records: a host that sends
 * headers and then stalls mid-body is the exact shape that produced the "stuck on pending" incident
 * on another provider's sandbox, and clearing the timeout once headers arrive leaves that unbounded.
 *
 * Never throws on a non-2xx. It returns `{ httpStatus, envelope, raw }` and lets `classifySuregifts`
 * decide, because the provider answers 401/403 as bare text rather than an envelope and an
 * unparseable body must land on INDETERMINATE rather than on "failed".
 */
async function suregiftsFetch(
  path: string,
  method: "GET" | "POST",
  body: Record<string, unknown> | null,
  label: string,
): Promise<{ httpStatus: number; envelope: SuregiftsEnvelope; raw: string }> {
  const cfg = paymentConfig.suregifts;
  if (!cfg.enabled) {
    throw new SuregiftsError(
      `SureGifts ${label} attempted with no credentials configured ` +
        `(SUREGIFTS_PUBLIC_KEY / SUREGIFTS_SECRET_KEY)`,
      null,
      null,
    );
  }

  const deadline = suregiftsTimeoutMs(method);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadline);
  try {
    const res = await fetch(`${cfg.baseUrl}${path}`, {
      method,
      headers: {
        /*
         * Built here rather than by callers, so there is exactly one place the credential pair is
         * assembled and exactly one place to audit. `Buffer.from(...).toString("base64")` rather
         * than `btoa` because the keys are opaque provider strings and `btoa` throws on anything
         * outside Latin-1 — a key with a stray character would fail as a crash rather than a 401.
         */
        Authorization: `Basic ${Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString("base64")}`,
        Accept: "application/json",
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const raw = await res.text();
    let envelope: SuregiftsEnvelope = {};
    try {
      envelope = raw ? (JSON.parse(raw) as SuregiftsEnvelope) : {};
    } catch {
      /*
       * Unparseable. Left as an empty envelope rather than thrown, so the classifier sees "no
       * status code" and answers INDETERMINATE. The provider's documented 401/403/500 bodies are
       * bare strings ("Unauthorized"), so this branch is the NORMAL path for an auth failure, not
       * an exotic one — and the wrong reaction to a reply we cannot read is to conclude the order
       * failed and refund a customer whose voucher may exist.
       *
       * The body is logged truncated. It cannot contain a voucher on this branch (a successful
       * order parses), but 200 characters is also all anybody needs to recognise "Unauthorized".
       */
      console.warn(
        `[SureGifts] ${label}: unparseable body (HTTP ${res.status}): ${raw.slice(0, 200)}`,
      );
    }
    return { httpStatus: res.status, envelope, raw };
  } catch (err: any) {
    if (err?.name === "AbortError") {
      const e = new SuregiftsError(
        `SureGifts ${label} timed out after ${deadline}ms`,
        null,
        null,
      ) as SuregiftsError & { code: string };
      // Tagged so `isSuregiftsTimeout` can recognise it. A timeout says NOTHING about whether the
      // order was created, and must never be read as a failure.
      (e as any).code = "ETIMEDOUT";
      throw e;
    }
    throw new SuregiftsError(
      `SureGifts ${label} failed: ${String(err?.message ?? err)}`,
      null,
      null,
    );
  } finally {
    clearTimeout(timer);
  }
}

// ── Verdict classification ──────────────────────────────────────────────────

/**
 * What PulsePay is allowed to conclude from a SureGifts reply.
 *
 *   ISSUED        — vouchers exist and are in our hands. Commit, store them, show the customer.
 *   PENDING       — the order was accepted and is being filled. Do NOT refund and do NOT retry;
 *                   requery by our reference until it resolves.
 *   FAILED        — the provider states a verdict: no vouchers, nothing owed. Safe to refund NOW.
 *   NO_ATTEMPT    — refused before any order existed (bad credentials, unlisted IP, bad product
 *                   code). Also safe to refund, and distinct from FAILED because it means the
 *                   configuration is wrong rather than the order — nobody should be paged for a
 *                   customer's declined purchase, and everybody should be paged for this.
 *   INDETERMINATE — we do not know. Park it for the reconciler. Never refund on this.
 *
 * The four-plus-one shape, and the rule that the classifier must be TOTAL, are taken from
 * `classifyVtpass`. Every unknown code, missing code and unreadable body lands on INDETERMINATE,
 * because the alternative — defaulting to failure — is the branch that refunds a customer who is
 * holding a live voucher.
 */
export type SuregiftsVerdict =
  | "ISSUED"
  | "PENDING"
  | "FAILED"
  | "NO_ATTEMPT"
  | "INDETERMINATE";

export interface SuregiftsClassification {
  verdict: SuregiftsVerdict;
  /** Operator-facing. Safe to log; never contains a voucher code or pin. */
  reason: string;
  /** The provider's own status code, when it gave one. */
  statusCode: string | null;
  /** The order, when the reply carried one. */
  order: SuregiftsOrder | null;
  /**
   * OUR prepaid float with the provider is empty (`statusCode` `02`).
   *
   * Carried as its own flag rather than left for somebody to re-derive from `statusCode`, because it
   * is the one refusal that is simultaneously safe for the customer and an emergency for us: no
   * voucher was minted so the refund is clean, but EVERY subsequent purchase fails the same way
   * until somebody tops the float up. It must page an operator, and the customer-facing copy must
   * never repeat the provider's wording — "insufficient wallet balance" is true of our float and
   * false of their wallet, and telling a customer their balance is short when it is not is the kind
   * of lie that generates a support ticket and a screenshot.
   */
  floatExhausted?: boolean;
}

/**
 * Order statuses the provider documents, mapped to what we may do.
 *
 * Listed exhaustively and individually rather than pattern-matched, so a status they add later is
 * unknown rather than accidentally grouped with whichever branch its spelling resembles.
 */
const ORDER_STATUS_VERDICT: Record<string, SuregiftsVerdict> = {
  // Vouchers are in the payload. The only status that lets us hand something to a customer.
  COMPLETED: "ISSUED",
  /*
   * Accepted, being filled. The docs are explicit that a Download order with `PROCESSING` does not
   * include the `vouchers` array at all — so this is not a partial success to be salvaged, it is a
   * promise to be requeried.
   */
  PROCESSING: "PENDING",
  /*
   * PARTIALLY_COMPLETED is PENDING, not ISSUED, and that is the most consequential line in this
   * table. It means some vouchers of a multi-quantity order exist and others do not. Treating it as
   * ISSUED would commit a debit for a quantity we did not receive; treating it as FAILED would
   * refund a customer who is holding live vouchers. Neither is acceptable, so it goes to the
   * reconciler — and the purchase path orders quantity 1, which is what keeps this rare.
   */
  PARTIALLY_COMPLETED: "PENDING",
  FAILED: "FAILED",
  CANCELED: "FAILED",
};

/**
 * The provider's business status codes, from the API Response Contracts page.
 *
 * Kept as data, with their documented wording, so a log line can say what a code MEANS instead of
 * printing two digits at an operator at 2am.
 *
 * Note the shape of this API: business failures come back as **HTTP 200** with a non-`00`
 * `statusCode`. Only 401, 403 and 500 are ever non-200. So a naive `res.ok` check reads every single
 * business failure as a success, which is why nothing in this module trusts the HTTP status alone.
 */
export const SUREGIFTS_STATUS_MEANING: Record<string, string> = {
  "00": "OK",
  "01": "Invalid request",
  "02": "Insufficient Wallet balance",
  "04": "Duplicate reference",
  "10": "Invalid amount",
  "24": "Server error",
  "27": "Product not found",
  "28": "Product not available",
  "40": "Order not found",
};

/**
 * `40` is "Order not found" — the requery path's normal negative answer.
 *
 * ## The trap, written down because it cost real money in a previous version of this file
 *
 * An earlier revision had `04` as "order not found", because the **Get Order endpoint page** shows
 * exactly that:
 *
 *     { "statusCode": "04", "message": "Order not found" }
 *
 * The **API Response Contracts page** says something different and, read together, incompatible:
 * `04` is *Duplicate reference* and `40` is *Order not found*. The two pages of the same
 * documentation contradict each other, and the digits are transposed, which is precisely how such a
 * mistake survives review.
 *
 * The consequence of believing the endpoint page is the worst outcome this integration has: a
 * requery that returns `04` gets read as "no order exists", the customer is refunded, and if the
 * real meaning was "duplicate reference" then an order DOES exist under that reference and we have
 * just given back the money for a live voucher. A bearer instrument we then cannot recover.
 *
 * So the code trusts NEITHER page over the other. `40` is treated as a definite negative. `04` is
 * treated as ambiguous and resolved by corroboration — see `classifyBusinessCode`.
 */
const ORDER_NOT_FOUND_CODE = "40";
const DUPLICATE_REFERENCE_CODE = "04";

/** Codes that mean the provider refused before any voucher could be minted. Safe to refund NOW. */
const NO_ATTEMPT_CODES: Record<string, string> = {
  /*
   * Our own bug in all three cases — a malformed body, an amount the product does not accept, or a
   * product code that is wrong or delisted. They are NO_ATTEMPT rather than FAILED because the fault
   * is ours, not the order's: a customer should get their money back instantly and an engineer
   * should be told, which is a different escalation from "the purchase declined".
   */
  "01": "the request was rejected as malformed",
  "10": "the amount was rejected — check the product's denominations and min/max before ordering",
  "27": "the product code does not exist",
  "28": "the product is not currently available (out of stock or delisted)",
};

/**
 * Resolve a non-`00` business code.
 *
 * Returns `null` when the code is unknown, so the caller falls through to its own INDETERMINATE
 * ending rather than this function inventing a verdict for a code a future release adds.
 */
function classifyBusinessCode(
  code: string,
  message: string,
  order: SuregiftsOrder | null,
  opts: { requery?: boolean },
): SuregiftsClassification | null {
  const named = SUREGIFTS_STATUS_MEANING[code];
  const suffix = `statusCode ${code}${named ? ` (${named})` : ""}${message ? ` — ${message}` : ""}`;

  if (code === "02") {
    return {
      verdict: "NO_ATTEMPT",
      reason:
        `OUR gift-card float with the provider is empty, so no voucher was minted: ${suffix}. ` +
        `Refund is safe. Every further purchase will fail identically until the float is topped up — ` +
        `this is an operator emergency, not a customer problem, and the customer must NOT be told ` +
        `their own balance was insufficient.`,
      statusCode: code,
      order,
      floatExhausted: true,
    };
  }

  if (NO_ATTEMPT_CODES[code]) {
    return {
      verdict: "NO_ATTEMPT",
      reason: `No order was created — ${NO_ATTEMPT_CODES[code]}: ${suffix}`,
      statusCode: code,
      order,
    };
  }

  if (code === "24") {
    /*
     * Their server broke. That says nothing about whether the order was created first, so it is the
     * textbook INDETERMINATE: requery the reference, and never refund off the back of it.
     */
    return {
      verdict: "INDETERMINATE",
      reason:
        `Provider server error — this does NOT establish whether an order was created, so the ` +
        `reference must be requeried rather than refunded: ${suffix}`,
      statusCode: code,
      order,
    };
  }

  if (code === ORDER_NOT_FOUND_CODE) {
    /*
     * On a requery this is the answer we asked for: we minted the reference and sent it, so if the
     * provider has no order under it, nothing was created. On a CREATE the same code makes no sense,
     * and a code that makes no sense is not evidence.
     */
    return opts.requery
      ? {
          verdict: "FAILED",
          reason: `Requery: provider has no order under our reference — ${suffix}`,
          statusCode: code,
          order: null,
        }
      : {
          verdict: "INDETERMINATE",
          reason:
            `Create returned "order not found", which is not a meaningful answer to a create and ` +
            `so is not treated as one: ${suffix}`,
          statusCode: code,
          order,
        };
  }

  if (code === DUPLICATE_REFERENCE_CODE) {
    /*
     * The ambiguous one. Per the contracts page this means the reference has already been used — so
     * an order EXISTS and the only safe move is to go and read it. Per the Get Order endpoint page
     * it means the order was not found, i.e. the opposite.
     *
     * Resolved by corroboration rather than by picking a side: the message text decides, and only
     * when it is unambiguous. Absent that, it is INDETERMINATE — a human looks, which is slow but
     * cannot refund a live voucher.
     *
     * On a create, a duplicate reference is in fact the IDEMPOTENCY path working as intended: it is
     * what we should see if a retry re-sends a reference whose first attempt did land. PENDING sends
     * the caller to requery and adopt the existing order, which is exactly right, and is why the
     * purchase path must persist its reference once and reuse it rather than minting a new one per
     * attempt.
     */
    if (opts.requery && /not\s*found/i.test(message)) {
      return {
        verdict: "FAILED",
        reason:
          `Requery: provider reports no order under our reference — ${suffix}. Read as a definite ` +
          `negative because the message corroborates it; the code alone would be ambiguous ` +
          `(the contracts page defines 04 as "Duplicate reference" and 40 as "Order not found").`,
        statusCode: code,
        order: null,
      };
    }
    if (/duplicate/i.test(message) || !opts.requery) {
      return {
        verdict: "PENDING",
        reason:
          `Reference already used at the provider, so an order exists under it — requery, do NOT ` +
          `refund and do NOT place a second order: ${suffix}`,
        statusCode: code,
        order,
      };
    }
    return {
      verdict: "INDETERMINATE",
      reason:
        `Ambiguous provider code: the contracts page defines 04 as "Duplicate reference" while the ` +
        `Get Order page shows 04 as "Order not found", and this message corroborates neither. ` +
        `Parked for a human rather than guessed, because the two readings imply opposite actions ` +
        `(requery vs refund): ${suffix}`,
      statusCode: code,
      order,
    };
  }

  return null;
}

export function classifySuregifts(
  httpStatus: number,
  envelope: SuregiftsEnvelope<SuregiftsOrder> | null,
  opts: { requery?: boolean } = {},
): SuregiftsClassification {
  const statusCode =
    typeof envelope?.statusCode === "string" && envelope.statusCode.trim()
      ? envelope.statusCode.trim()
      : null;
  const order = (envelope?.data ?? null) as SuregiftsOrder | null;
  const message = typeof envelope?.message === "string" ? envelope.message : "";

  /*
   * ── AUTH AND ALLOWLIST FAILURES COME FIRST ────────────────────────────────
   *
   * 401/403 are answered as bare text, so there is no envelope to read and the order status table
   * below would see nothing. They are NO_ATTEMPT: refusal happened before an order existed, so a
   * refund is safe — and it is a configuration fault, so the reason names the two causes rather
   * than saying "unauthorized". The IP allowlist is the one that wastes an afternoon, because the
   * keys look right and every call fails identically.
   */
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      verdict: "NO_ATTEMPT",
      reason:
        `HTTP ${httpStatus} — no order was created. Either the credential pair is wrong, or this ` +
        `deployment's egress IP is not on the provider's allowed-IP list (Developer > Allowed IPs). ` +
        `A correct key set still fails from an unlisted address.`,
      statusCode,
      order: null,
    };
  }

  const rawStatus = typeof order?.status === "string" ? order.status.trim().toUpperCase() : "";
  const mapped = rawStatus ? ORDER_STATUS_VERDICT[rawStatus] : undefined;
  const usable = (order?.vouchers ?? []).filter((v) => !!v?.code);

  /*
   * ── POSSESSION IS GROUND TRUTH ─────────────────────────────────────────────
   *
   * Checked before the status codes, and that ordering is deliberate. If a COMPLETED order arrived
   * carrying a usable voucher code then we are holding a bearer instrument, and no accompanying
   * business code can make that untrue. Letting a stray `statusCode` on the envelope route this
   * reply to NO_ATTEMPT would discard a voucher the provider has already debited us for and refund a
   * customer who could still spend it.
   */
  if (mapped === "ISSUED" && usable.length > 0) {
    return {
      verdict: "ISSUED",
      reason: `Order ${rawStatus} with ${usable.length} voucher(s)`,
      statusCode,
      order: order ?? null,
    };
  }

  /*
   * ── BUSINESS CODES ────────────────────────────────────────────────────────
   *
   * Business failures arrive as HTTP 200 with a non-`00` code, so this is where almost every real
   * refusal is decided — insufficient float, bad amount, unknown product, duplicate reference.
   */
  if (statusCode && statusCode !== "00") {
    const byCode = classifyBusinessCode(statusCode, message, order ?? null, opts);
    if (byCode) return byCode;
  }

  if (mapped === "ISSUED") {
    /*
     * COMPLETED with nothing in it. Necessary but not sufficient: trusting the status here would
     * show the customer a gift card with no code inside.
     */
    return {
      verdict: "INDETERMINATE",
      reason:
        `Order reports ${rawStatus} but carries no voucher code. Parked rather than trusted: a ` +
        `completed order with nothing in it is a contradiction, and the customer has been debited.`,
      statusCode,
      order: order ?? null,
    };
  }

  if (mapped) {
    return {
      verdict: mapped,
      reason: `Order status ${rawStatus}${message ? ` — ${message}` : ""}`,
      statusCode,
      order: order ?? null,
    };
  }

  if (httpStatus >= 500) {
    /*
     * Documented as the only other non-200 they emit, answered as bare text, and explicitly to be
     * retried with backoff. It is INDETERMINATE and not FAILED: a 500 can be raised after the order
     * was created.
     */
    return {
      verdict: "INDETERMINATE",
      reason:
        `HTTP ${httpStatus} from the provider. This does NOT establish whether an order was ` +
        `created — requery the reference with backoff rather than refunding.`,
      statusCode,
      order: order ?? null,
    };
  }

  /*
   * No recognisable order status and no code we know. The honest answer is that we do not know, and
   * the customer's money stays where it is until the reconciler finds out.
   */
  return {
    verdict: "INDETERMINATE",
    reason:
      `Unrecognised reply (HTTP ${httpStatus}` +
      `${statusCode ? `, statusCode ${statusCode}` : ", no statusCode"}` +
      `${rawStatus ? `, order status ${rawStatus}` : ", no order status"})` +
      `${message ? ` — ${message}` : ""}`,
    statusCode,
    order: order ?? null,
  };
}

// ── Redaction ───────────────────────────────────────────────────────────────

/**
 * An order with its voucher secrets removed, for logging and for storing a provider payload.
 *
 * Exists so the reconciler and any webhook handler can record what they saw WITHOUT the thing that
 * must not be recorded. `code` and `pin` are dropped entirely rather than masked: a masked code is
 * still a leak of length and prefix, and nothing downstream has a reason to know either.
 *
 * The serial is kept. It identifies a voucher for support without being able to spend it, which is
 * exactly the trade a PAN's last four makes.
 */
export function redactVoucher(v: SuregiftsVoucher): Record<string, unknown> {
  return {
    value: v.value ?? null,
    serial: v.serial ?? null,
    expiryDate: v.expiryDate ?? null,
    status: v.status ?? null,
    hasCode: !!v.code,
    hasPin: !!v.pin,
  };
}

/** The same, for a whole order. Safe to `JSON.stringify` into a log line or an events table. */
export function redactOrder(order: SuregiftsOrder | null): Record<string, unknown> | null {
  if (!order) return null;
  return {
    orderNumber: order.orderNumber ?? null,
    reference: order.reference ?? null,
    status: order.status ?? null,
    vouchers: (order.vouchers ?? []).map(redactVoucher),
  };
}

// ── Operations ──────────────────────────────────────────────────────────────

/** The provider's documented maximum for `Limit` on `/v2/products`. Asking for more is an error. */
const CATALOGUE_PAGE_SIZE = 500;

/**
 * Hard stop on pagination: 20 pages × 500 = 10,000 products.
 *
 * A bound is here because the loop's exit condition depends on the provider behaving — a host that
 * ignores `Skip` and returns a full page every time would spin for ever, holding a request open and
 * growing an array until the process dies. The cap turns that into a logged, truncated catalogue.
 */
const CATALOGUE_MAX_PAGES = 20;

/**
 * The catalogue: which gift cards can be sold, and under what `productCode`.
 *
 * ## Why this pages
 *
 * `/v2/products` takes `Limit` (max 500, and 500 is also the default) and `Skip` (base 0). A single
 * unpaged call therefore returns AT MOST 500 products and gives no indication that more exist — it
 * is not an error, it is a quietly truncated catalogue. A merchant sitting at position 501 would
 * simply never be purchasable, and the symptom is "why is Shoprite missing", which nobody traces to
 * a missing query parameter.
 *
 * A read, so it takes the short deadline and may be retried freely. Callers should cache the result —
 * this function deliberately does not, because a cache with no invalidation policy hidden inside a
 * transport module is how a delisted product keeps being sold.
 */
export async function catalogue(
  opts: { countryCode?: string } = {},
): Promise<{
  products: SuregiftsProduct[];
  statusCode: string | null;
  httpStatus: number;
  /** True when pagination hit `CATALOGUE_MAX_PAGES` — the list is incomplete and must not be cached as authoritative. */
  truncated: boolean;
}> {
  const products: SuregiftsProduct[] = [];
  let httpStatus = 0;
  let statusCode: string | null = null;
  let truncated = false;

  for (let page = 0; page < CATALOGUE_MAX_PAGES; page++) {
    const params = new URLSearchParams({
      Limit: String(CATALOGUE_PAGE_SIZE),
      Skip: String(page * CATALOGUE_PAGE_SIZE),
    });
    if (opts.countryCode) params.set("CountryCode", opts.countryCode);

    const res = await suregiftsFetch(
      `/v2/products?${params.toString()}`,
      "GET",
      null,
      `catalogue page ${page}`,
    );
    httpStatus = res.httpStatus;
    statusCode =
      typeof res.envelope.statusCode === "string" ? res.envelope.statusCode : null;

    const data = res.envelope.data;
    if (!Array.isArray(data)) {
      /*
       * Not a page of products — an auth failure, a business code, or an unreadable body. Stop and
       * hand the caller whatever came back so it can decide; do NOT keep paging into an error.
       */
      break;
    }

    products.push(...(data as SuregiftsProduct[]));

    // A short page is the last page. This is the normal exit.
    if (data.length < CATALOGUE_PAGE_SIZE) break;

    if (page === CATALOGUE_MAX_PAGES - 1) {
      truncated = true;
      console.warn(
        `[SureGifts] catalogue hit the ${CATALOGUE_MAX_PAGES}-page cap ` +
          `(${products.length} products). The list is incomplete.`,
      );
    }
  }

  return { products, statusCode, httpStatus, truncated };
}

/**
 * Whether the provider will accept `amount` for this product — checked BEFORE the wallet is debited.
 *
 * ## Why this has to exist
 *
 * Products constrain their value in two different ways: a list of fixed `denominations`, and/or a
 * `minValue`/`maxValue` range. Send anything else and the order comes back `statusCode` `10`
 * (Invalid amount). That is classified NO_ATTEMPT so the money is returned, but a refund is still a
 * failed purchase the customer saw, a reversal in their statement and a plausible support ticket —
 * all for a condition we can evaluate locally for free.
 *
 * ## The direction of the trade
 *
 * The union is permissive: an amount is accepted if it matches EITHER constraint, and a product that
 * declares neither is allowed through unvalidated (with `verified: false`, so a caller that wants to
 * be strict can be). This is chosen deliberately, because the two errors are not symmetrical:
 *
 *   · Too permissive → the provider refuses, we classify NO_ATTEMPT, the customer is refunded
 *     immediately and automatically. Recoverable.
 *   · Too strict → we refuse a purchase the provider would have honoured. The customer cannot buy a
 *     thing that is genuinely for sale, and no log anywhere says why, because from our side nothing
 *     failed.
 *
 * Given a guess is unavoidable, guess in the direction whose failure mode has an automatic remedy.
 */
export function isAmountAllowedForProduct(
  product: SuregiftsProduct,
  amount: number,
  expectedCurrency?: string,
): { ok: boolean; verified: boolean; reason: string } {
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, verified: true, reason: `Amount must be a positive number, got ${amount}` };
  }

  if (
    expectedCurrency &&
    typeof product.currency === "string" &&
    product.currency.trim() &&
    product.currency.trim().toUpperCase() !== expectedCurrency.trim().toUpperCase()
  ) {
    /*
     * A real possibility rather than a theoretical one: the catalogue carries USD and GHS products
     * alongside NGN. Selling a USD product for a naira figure would debit ₦5,000 and order a $5,000
     * voucher against our float.
     */
    return {
      ok: false,
      verified: true,
      reason:
        `Product ${product.code ?? "?"} is priced in ${product.currency} but the order is in ` +
        `${expectedCurrency}. Refusing rather than ordering a foreign-currency voucher.`,
    };
  }

  const denominations = (product.denominations ?? []).filter(
    (d): d is number => typeof d === "number" && Number.isFinite(d),
  );
  const min = typeof product.minValue === "number" ? product.minValue : null;
  const max = typeof product.maxValue === "number" ? product.maxValue : null;

  if (denominations.includes(amount)) {
    return { ok: true, verified: true, reason: `Matches a fixed denomination (${amount})` };
  }

  const hasRange = min !== null || max !== null;
  if (hasRange) {
    const aboveMin = min === null || amount >= min;
    const belowMax = max === null || amount <= max;
    if (aboveMin && belowMax) {
      return {
        ok: true,
        verified: true,
        reason: `Within the product range (${min ?? "-∞"}–${max ?? "∞"})`,
      };
    }
    return {
      ok: false,
      verified: true,
      reason:
        `Amount ${amount} is outside the product range (${min ?? "-∞"}–${max ?? "∞"})` +
        `${denominations.length ? ` and is not one of its denominations (${denominations.join(", ")})` : ""}`,
    };
  }

  if (denominations.length) {
    return {
      ok: false,
      verified: true,
      reason: `Amount ${amount} is not one of the product's denominations (${denominations.join(", ")})`,
    };
  }

  return {
    ok: true,
    verified: false,
    reason:
      `Product ${product.code ?? "?"} declares neither denominations nor a min/max, so the amount ` +
      `could not be checked locally. Allowed through; the provider is the authority and a refusal ` +
      `arrives as statusCode 10, which refunds automatically.`,
  };
}

/**
 * Our float with the provider, per currency.
 *
 * Vouchers are prepaid: this is the balance every order draws down, and an exhausted float fails
 * orders that are otherwise perfectly valid. Read by readiness and by the float alarm, for the same
 * reason VTpass's `walletBalance` is.
 */
export async function wallets(): Promise<{
  wallets: SuregiftsWallet[];
  statusCode: string | null;
  httpStatus: number;
}> {
  const { httpStatus, envelope } = await suregiftsFetch(
    "/v2/transactions/wallets",
    "GET",
    null,
    "wallets",
  );
  const data = envelope.data;
  return {
    wallets: Array.isArray(data) ? (data as SuregiftsWallet[]) : [],
    statusCode: typeof envelope.statusCode === "string" ? envelope.statusCode : null,
    httpStatus,
  };
}

/**
 * Create a DOWNLOAD order — the provider returns the voucher code and PIN to us.
 *
 * ## Why not `POST /v2/orders/recipients`
 *
 * The recipients endpoint emails each voucher directly, using one of the provider's templates, from
 * the provider's own domain and branding. It is the more convenient endpoint and it is the wrong one
 * for a white label: the customer would receive a gift card from a company they have never heard of,
 * for a purchase they made inside PulsePay. It would also put the voucher code in an email we do not
 * control and cannot revoke.
 *
 * So: download orders only. The code comes back on this response, PulsePay stores it encrypted and
 * PulsePay delivers it. There is no code path in this module that can send a recipient order, which
 * is deliberate — the endpoint is absent rather than available-but-unused.
 *
 * ## `pin` is not supplied
 *
 * The API accepts a preferred 4-digit PIN and generates a random one when it is omitted. It is
 * omitted, always. A PulsePay-chosen PIN would either be a constant (making every voucher we ever
 * sell openable with the same four digits) or derived from something we hold (making it guessable
 * from data we might leak elsewhere). A provider-generated random PIN is neither.
 *
 * ## Quantity
 *
 * Exactly one voucher per order. The API supports batching and this integration does not use it:
 * `PARTIALLY_COMPLETED` — some vouchers issued, some not — has no good resolution against a single
 * wallet debit, and quantity 1 makes that status nearly unreachable instead of merely rare.
 */
export async function createOrder(input: {
  /** OUR reference, from `suregiftsOrderReference`, already persisted against the transaction. */
  reference: string;
  productCode: string;
  /** Price per voucher, in the currency of the product. */
  amount: number;
}): Promise<SuregiftsClassification & { httpStatus: number }> {
  const { httpStatus, envelope } = await suregiftsFetch(
    "/v2/orders",
    "POST",
    {
      reference: input.reference,
      productCode: input.productCode,
      amount: input.amount,
      quantity: 1,
    },
    `createOrder ${input.reference}`,
  );
  return {
    ...classifySuregifts(httpStatus, envelope as SuregiftsEnvelope<SuregiftsOrder>),
    httpStatus,
  };
}

/**
 * Requery an order by OUR reference — the settle path for anything left PENDING or INDETERMINATE.
 *
 * `GET /v2/orders/{reference}` takes the client-provided reference, which is what makes this
 * integration reconcilable at all: we can always ask "what happened to the order I asked for",
 * using a string we minted and stored before the order call, with no dependence on having received
 * or kept their `orderNumber`.
 *
 * `requery: true` is passed to the classifier so that "no order under this reference" can be read as
 * a definite negative here, which it is not on a create.
 */
export async function getOrder(
  reference: string,
): Promise<SuregiftsClassification & { httpStatus: number }> {
  const { httpStatus, envelope } = await suregiftsFetch(
    `/v2/orders/${encodeURIComponent(reference)}`,
    "GET",
    null,
    `getOrder ${reference}`,
  );
  return {
    ...classifySuregifts(httpStatus, envelope as SuregiftsEnvelope<SuregiftsOrder>, {
      requery: true,
    }),
    httpStatus,
  };
}

/**
 * Whether a voucher we already issued is still live, and what is left on it.
 *
 * Takes the voucher CODE, which means the caller has to decrypt a stored secret to use it. That is
 * acceptable for a support or balance-check path and it is the reason this returns only the status
 * fields: nothing here echoes the code back, so a response cannot be logged into a leak.
 */
export async function voucherStatus(code: string): Promise<{
  status: string | null;
  value: number | null;
  expiryDate: string | null;
  statusCode: string | null;
  httpStatus: number;
}> {
  const { httpStatus, envelope } = await suregiftsFetch(
    `/v2/vouchers/status/${encodeURIComponent(code)}`,
    "GET",
    null,
    // The code is a secret, so the label carries no identifier at all. Every other operation names
    // its reference here; this one cannot, and an opaque log line is the correct trade.
    "voucherStatus",
  );
  const data = (envelope.data ?? {}) as Record<string, unknown>;
  return {
    status: typeof data.status === "string" ? data.status : null,
    value: typeof data.value === "number" ? data.value : null,
    expiryDate: typeof data.expiryDate === "string" ? data.expiryDate : null,
    statusCode: typeof envelope.statusCode === "string" ? envelope.statusCode : null,
    httpStatus,
  };
}
