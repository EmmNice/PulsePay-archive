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

export interface SuregiftsProduct {
  /** The `productCode` an order is placed against, e.g. `SGF_4`. */
  code?: string | null;
  name?: string | null;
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
 * Provider `statusCode` values that mean the request never became an order.
 *
 * Only `"00"` is documented as success and the rest are described as "defined in the SureGifts API
 * status codes", which this integration does not have a complete copy of. So rather than guess a
 * mapping, anything non-`00` that is not accompanied by a recognisable order status is treated as
 * INDETERMINATE — except the one code the docs DO show, which is worth naming because it is the
 * requery path's normal negative answer.
 */
const ORDER_NOT_FOUND_CODE = "04";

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

  /*
   * A requery that says "not found" is a real answer, and it is the ONE case where absence is
   * informative: we minted the reference and sent it, so if the provider has no order under it, no
   * order was created. Safe to refund.
   *
   * Only on the requery path. The same code on a create response would mean something else, and
   * guessing would be worse than parking it.
   */
  if (opts.requery && statusCode === ORDER_NOT_FOUND_CODE) {
    return {
      verdict: "FAILED",
      reason: `Requery: provider has no order under our reference (statusCode ${statusCode})`,
      statusCode,
      order: null,
    };
  }

  const rawStatus = typeof order?.status === "string" ? order.status.trim().toUpperCase() : "";
  const mapped = rawStatus ? ORDER_STATUS_VERDICT[rawStatus] : undefined;

  if (mapped === "ISSUED") {
    /*
     * COMPLETED is necessary but not sufficient. The verdict is ISSUED only if a voucher with a
     * usable code actually arrived — a completed order with an empty `vouchers` array is a
     * contradiction, and resolving it in the customer's favour by trusting the status would show
     * them a gift card with no code in it.
     */
    const usable = (order?.vouchers ?? []).filter((v) => !!v?.code);
    if (usable.length === 0) {
      return {
        verdict: "INDETERMINATE",
        reason:
          `Order reports ${rawStatus} but carries no voucher code. Parked rather than trusted: a ` +
          `completed order with nothing in it is a contradiction, and the customer has been debited.`,
        statusCode,
        order: order ?? null,
      };
    }
    return {
      verdict: "ISSUED",
      reason: `Order ${rawStatus} with ${usable.length} voucher(s)`,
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

  /*
   * No recognisable order status. If the envelope said `00` we are in an undocumented shape; if it
   * said anything else we do not have their full code table. Either way the honest answer is that we
   * do not know, and the customer's money stays where it is until the reconciler finds out.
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

/**
 * The catalogue: which gift cards can be sold, and under what `productCode`.
 *
 * A read, so it takes the short deadline and may be retried freely. Callers should cache it — this
 * function deliberately does not, because a cache with no invalidation policy hidden inside a
 * transport module is how a delisted product keeps being sold.
 */
export async function catalogue(): Promise<{
  products: SuregiftsProduct[];
  statusCode: string | null;
  httpStatus: number;
}> {
  const { httpStatus, envelope } = await suregiftsFetch("/v2/products", "GET", null, "catalogue");
  const data = envelope.data;
  return {
    products: Array.isArray(data) ? (data as SuregiftsProduct[]) : [],
    statusCode: typeof envelope.statusCode === "string" ? envelope.statusCode : null,
    httpStatus,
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
