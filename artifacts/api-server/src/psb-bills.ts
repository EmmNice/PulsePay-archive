/**
 * 9PSB VAS bills payment (airtime, data, electricity, cable), the primary bill provider.
 *
 * Same money-safety contract as flutterwave-bills.ts: the caller debits the wallet first, then
 * calls deliverBill(). A confirmed provider failure refunds atomically and marks the debit
 * `refunded`; an uncertain outcome is marked `processing` for the reconciler and never refunded.
 * Refunds use the shared `REFUND-<txId>` reference so they stay idempotent across providers.
 * bills.ts falls back to the next provider only when this one reports `unconfigured`.
 */
import { db } from "./db";
import { NETWORK_IDS } from "@workspace/nigeria";
import { bankControls, transactions } from "@workspace/db";
import { eq, and, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { storage } from "./storage";
import { isDuplicateRefund } from "./refundGuard";
import { recordProviderCost } from "./billProviderCost.js";
/* 9PSB rejects anything that is not a valid NGN number, and a smartcard id is not one. */
import { normalizeNgPhone } from "./localAuth.js";
import { isFlutterwaveTaggedPlanId } from "./billers/flutterwavePlanTag.js";
import { RECONCILIATION_REQUIRED, RECONCILIATION_RESOLVED } from "./migrate_reconciliation.js";
import { describeBackoff, isRequeryDue } from "./bills/requeryBackoff.js";
import { claimBillRefund, markBillRefunded } from "./bills/outcomeRecord.js";
import { catalogueBillerId } from "./billerCatalogue.js";
import {
  psbVasEnabled,
  psbVasRecoveryEnabled,
  toPsbNetworkName,
  purchaseAirtime,
  purchaseData,
  getTopupStatus,
  getBillerFields,
  validateBillerInputs,
  initiateBillsPayment,
  getBillsPaymentStatus,
  isVasTimeout,
  isVasDefinitiveFailure,
  isVasMalformedRequest,
  isVasProviderFault,
  vasResponseCode,
  vasSandboxMode,
} from "./psb-vas";

const PRODUCT_MAP_KEY = "bills_product_map_9psb";

export type BillKind = "airtime" | "data" | "electricity" | "cable";

const KIND_PREFIX: Record<BillKind, string> = {
  airtime: "A",
  data: "D",
  electricity: "E",
  cable: "C",
};

/**
 * Deterministic, provider-global transaction reference.
 *
 * 9PSB requires references of 18 to 25 characters and rejects shorter ones with a 400. It stores
 * ours with a `PPY-` prefix, so their dashboard and statements will not string-match. 9PSB
 * deduplicates references across all its clients, so new vends use "9P" + kind + an eight-character
 * namespace + a 13-digit transaction id (24 characters). Legacy 18-character and two-character
 * namespace references are parsed only. The namespace must be allocated once and never rotated.
 */
export const PSB_LEGACY_REFERENCE_LENGTH = 18;
export const PSB_REFERENCE_MIN_LENGTH = 18;
export const PSB_REFERENCE_MAX_LENGTH = 25;
export const PSB_REFERENCE_NAMESPACE_LENGTH = 8;
export const PSB_NAMESPACED_REFERENCE_LENGTH = 3 + PSB_REFERENCE_NAMESPACE_LENGTH + 13;

function checkedTransactionId(txId: number): string {
  if (!Number.isSafeInteger(txId) || txId <= 0) {
    throw new Error(`9PSB bill transaction id must be a positive safe integer, got ${txId}`);
  }
  return String(txId);
}

/** Legacy format retained only for parsing and reconciliation of pre-namespace rows. */
export function legacyBillReference(kind: BillKind, txId: number): string {
  const prefix = `9P${KIND_PREFIX[kind]}`;
  const ref = `${prefix}${checkedTransactionId(txId).padStart(PSB_LEGACY_REFERENCE_LENGTH - prefix.length, "0")}`;
  if (ref.length !== PSB_LEGACY_REFERENCE_LENGTH) {
    throw new Error(`9PSB legacy bill reference overflow for txId ${txId}`);
  }
  return ref;
}

/** Generates the permanent provider-global identity for a new 9PSB vend. */
export function namespacedBillReference(kind: BillKind, txId: number, namespaceInput: string): string {
  const namespace = namespaceInput.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]{7}$/.test(namespace)) {
    throw new Error(
      "9PSB bill reference namespace must be eight alphanumeric characters and start with a letter",
    );
  }
  const prefix = `9P${KIND_PREFIX[kind]}${namespace}`;
  const ref = `${prefix}${checkedTransactionId(txId).padStart(PSB_NAMESPACED_REFERENCE_LENGTH - prefix.length, "0")}`;
  if (ref.length !== PSB_NAMESPACED_REFERENCE_LENGTH) {
    throw new Error(`9PSB namespaced bill reference overflow for txId ${txId}`);
  }
  if (ref.length < PSB_REFERENCE_MIN_LENGTH || ref.length > PSB_REFERENCE_MAX_LENGTH) {
    throw new Error(`9PSB namespaced bill reference must be ${PSB_REFERENCE_MIN_LENGTH}-${PSB_REFERENCE_MAX_LENGTH} characters`);
  }
  return ref;
}

/** Generates legacy references only when no namespace is configured (tests and historical tooling). */
export function billReference(kind: BillKind, txId: number): string {
  const namespace = process.env.PSB_VAS_REFERENCE_ERA;
  return namespace ? namespacedBillReference(kind, txId, namespace) : legacyBillReference(kind, txId);
}

/**
 * The inverse of `billReference`: which transaction does this 9PSB reference name?
 *
 * The `meterToken` webhook uses this to pick the row that receives an electricity token, so a wrong
 * answer gives one customer's token to another. Anything unrecognised returns null. It is parsed
 * rather than looked up because the webhook can arrive before our own write lands. 9PSB's
 * notifications can carry their `PPY-` prefix, which is stripped case-insensitively.
 */
function parseBillReference(raw: string | null | undefined): {
  kind: BillKind;
  transactionId: number;
  bareReference: string;
} | null {
  const bareReference = String(raw ?? "").trim().replace(/^PPY-/i, "").toUpperCase();
  if (
    bareReference.length < PSB_REFERENCE_MIN_LENGTH ||
    bareReference.length > PSB_REFERENCE_MAX_LENGTH
  ) return null;

  const legacy = /^9P([ADEC])(\d{15})$/.exec(bareReference);
  // Older two-character namespace references stay readable for delayed callbacks.
  const shortNamespace = /^9P([ADEC])([A-Z][A-Z0-9])(\d{13})$/.exec(bareReference);
  const permanentNamespace = /^9P([ADEC])([A-Z][A-Z0-9]{7})(\d{13})$/.exec(bareReference);
  const match = permanentNamespace ?? shortNamespace ?? legacy;
  if (!match) return null;

  const letter = match[1]!;
  const digits = permanentNamespace
    ? permanentNamespace[3]!
    : shortNamespace
      ? shortNamespace[3]!
      : legacy![2]!;
  const transactionId = Number.parseInt(digits, 10);
  if (!Number.isSafeInteger(transactionId) || transactionId <= 0) return null;

  const entry = Object.entries(KIND_PREFIX).find(([, prefix]) => prefix === letter);
  if (!entry) return null;
  return { kind: entry[0] as BillKind, transactionId, bareReference };
}

export function transactionIdFromBillReference(raw: string | null | undefined): number | null {
  return parseBillReference(raw)?.transactionId ?? null;
}

/** Which product a 9PSB reference names, for logging and for refusing a token on a non-electricity row. */
export function billKindFromReference(raw: string | null | undefined): BillKind | null {
  return parseBillReference(raw)?.kind ?? null;
}

// Product map (stored in bank_controls): electricity/cable map the `${provider}:${type}` product
// key to a 9PSB billerId. Airtime needs no map, and data takes productId live from GET DATA PLANS
// with productKey `${network}:${productId}`.

/**
 * The networks 9PSB VAS sells top-ups for.
 *
 * `toPsbNetworkName` returns unknown networks unchanged, so without this guard a Spectranet bundle
 * goes to 9PSB, is refused and refunded, and never falls back to VTpass. An unsupported network is
 * reported as `unconfigured` before any request is sent, so falling back cannot double-vend.
 * Falling back on `refunded` is unsafe because the provider confirmed it tried.
 */
const PSB_TOPUP_NETWORKS: ReadonlySet<string> = new Set(
  NETWORK_IDS.map((id) => toPsbNetworkName(id)),
);

/** Can 9PSB vend a top-up for this network? Normalises like the vend does, so T2 counts as 9MOBILE. */
export function psbSellsNetwork(network: string | null | undefined): boolean {
  const raw = String(network ?? "").trim();
  if (!raw) return false;
  return PSB_TOPUP_NETWORKS.has(toPsbNetworkName(raw));
}

export type ProductMap = Partial<Record<"electricity" | "cable", Record<string, string>>>;

export async function getProductMap(): Promise<ProductMap> {
  const [row] = await db.select({ value: bankControls.value }).from(bankControls).where(eq(bankControls.key, PRODUCT_MAP_KEY));
  if (!row?.value) return {};
  try {
    return JSON.parse(row.value) as ProductMap;
  } catch (err: any) {
    console.error(`[9PsbBillsConfig] CRITICAL: ${PRODUCT_MAP_KEY} is not valid JSON — bill delivery is DISABLED until fixed. ${err?.message}`);
    return {};
  }
}

export async function setProductMap(map: ProductMap): Promise<void> {
  const value = JSON.stringify(map ?? {});
  JSON.parse(value);
  await db.insert(bankControls).values({ key: PRODUCT_MAP_KEY, value })
    .onConflictDoUpdate({ target: bankControls.key, set: { value, updatedAt: new Date() } });
}

/**
 * The 9PSB biller id for a product key: the admin map first, then 9PSB's own catalogue.
 *
 * The catalogue fallback avoids one map entry per cable bouquet; see `catalogueBillerId` in
 * billerCatalogue.ts. A biller id names the biller, not the package, so bouquet selection is
 * still handled by `resolveBillsItemId`.
 */
async function resolveBillerId(kind: "electricity" | "cable", productKey: string): Promise<string | null> {
  const map = await getProductMap();
  const mapped = map[kind]?.[productKey];
  if (mapped && String(mapped).trim()) return String(mapped).trim();

  try {
    const fromCatalogue = await catalogueBillerId(kind, productKey);
    if (!fromCatalogue) {
      /* A mapping problem, logged separately from the outage case in the catch below. */
      console.warn(
        `[9PsbBills] 9PSB's ${kind} catalogue has no biller matching "${String(productKey).split(":")[0]}" ` +
          `— see clientBillerId in billerCatalogue.ts for how provider names are matched to these ids.`,
      );
    }
    return fromCatalogue;
  } catch (err: any) {
    // A failed catalogue read reports `unconfigured`, so the chain moves on with no vend attempted.
    console.warn(
      `[9PsbBills] catalogue biller lookup failed for ${kind}/${productKey}: ${err?.message}`,
    );
    return null;
  }
}

/**
 * 9PSB requires an `itemId` on every bills payment (`fields/<biller>` marks it required) and
 * answers 400 "itemId is required" without one. For electricity it is the vend type
 * (VT01 prepaid, VT02 postpaid). For cable it is the bouquet, which must come from the bill
 * catalogue mapping, never from the amount or the bouquet name.
 */

/** `prepaid` / `postpaid` → 9PSB's vend-type items, the same for every disco checked. */
const PSB_METER_ITEM_IDS: Readonly<Record<string, string>> = {
  prepaid: "VT01",
  postpaid: "VT02",
};

/**
 * Amount sent on a verification when the customer has not chosen one yet.
 *
 * 9PSB refuse `validate` without an `amount`. `validate` moves no money and any echoed amount is ignored.
 */
const IDENTITY_PROBE_AMOUNT = 1000;

/** The customer's amount if it is a positive number; otherwise the caller uses the identity probe. */
function intendedAmount(raw: string | undefined): number | null {
  const n = Number.parseFloat(String(raw ?? "").trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function psbMeterItemId(productKey: string): string | null {
  const type = String(productKey ?? "").split(":")[1]?.trim().toLowerCase();
  if (!type) return null;
  return PSB_METER_ITEM_IDS[type] ?? null;
}

/**
 * Resolve the `itemId` for a bills payment, or null when it cannot be established safely.
 *
 * The caller reports null as `unconfigured` before any request, so the next provider can be tried.
 */
async function resolveBillsItemId(
  kind: "electricity" | "cable",
  billerId: string,
  opts: DeliverBillOpts,
): Promise<string | null> {
  // An explicit itemId from the caller always wins: it came from the biller's own field list.
  if (opts.itemId && String(opts.itemId).trim()) return String(opts.itemId).trim();

  if (kind === "electricity") {
    const item = psbMeterItemId(opts.productKey);
    if (!item) {
      console.error(
        `[9PsbBills] electricity "${opts.productKey}" has no prepaid/postpaid half, so 9PSB's ` +
          `required vend type cannot be derived — reporting unconfigured rather than guessing.`,
      );
    }
    return item;
  }

  // Cable needs an explicit mapping. `opts.amount` is PulsePay's retail price, unrelated to 9PSB's
  // bouquet prices, so matching on it could vend the wrong bouquet. Nothing has been sent yet.
  console.error(
    `[9PsbBills] cable ${opts.productKey} (tx ${opts.transactionId}) has no mapped 9PSB itemId. ` +
      `A bouquet is never inferred from the amount charged — that is PulsePay's retail price, not ` +
      `9PSB's. Map this package to its 9PSB itemId in the bill catalogue. Reporting unconfigured; ` +
      `nothing was sent.`,
  );
  return null;
}

// Transaction state helpers, same semantics as flutterwave-bills.ts.

async function stampProviderReference(txId: number, providerRef: string): Promise<void> {
  const statement = db
    .update(transactions)
    .set({
      gatewayTransactionReference: providerRef,
      billProvider: sql`COALESCE(${transactions.billProvider}, 'psb')`,
    })
    .where(
      and(
        eq(transactions.id, txId),
        or(
          isNull(transactions.gatewayTransactionReference),
          eq(transactions.gatewayTransactionReference, providerRef),
        ),
      ),
    );

  // Unit mocks lack RETURNING. In production it proves a different existing reference did not win.
  if (typeof (statement as any).returning === "function") {
    const [claimed] = await (statement as any).returning({ id: transactions.id });
    if (!claimed) {
      throw new Error(`BILL_REFERENCE_CONFLICT: transaction ${txId} already has a different provider reference`);
    }
  } else {
    await statement;
  }
}

async function markTx(txId: number, status: string, providerRef?: string) {
  const set: Record<string, any> = { status };
  if (providerRef) {
    set.gatewayTransactionReference = providerRef; // shared generic column, name predates multi-provider support
    // Claim the row for 9PSB with the reference, so other providers' reconcilers never requery it.
    set.billProvider = "psb";
  }
  await db.update(transactions).set(set).where(eq(transactions.id, txId));
}

/** "Auto-refund: airtime (MTN) #63 failed at provider": names the network so the app can show its logo. */
export function autoRefundNote(tx: { id: number | string; type: string | null; note?: string | null }): string {
  const network = /\(([^)]+)\)/.exec(String(tx.note ?? ""))?.[1]?.trim();
  return `Auto-refund: ${tx.type}${network ? ` (${network})` : ""} #${tx.id} failed at provider`;
}

/** "Refund: airtime (Glo) #43 …": names the network from the purchase note so the app can show its logo. */
export function sandboxRefundNote(tx: { id: number; type: string | null; note?: string | null }): string {
  const network = /\(([^)]+)\)/.exec(String(tx.note ?? ""))?.[1]?.trim();
  return `Refund: ${tx.type}${network ? ` (${network})` : ""} #${tx.id} was not confirmed by the provider`;
}

async function refundOnce(txId: number, walletId: number, amount: number, note: string): Promise<boolean> {
  const refundRef = `REFUND-${txId}`;
  try {
    await storage.creditWallet(walletId, amount, note, "bill_refund", { gatewayReference: refundRef });
    return true;
  } catch (err: any) {
    // Drizzle wraps the driver error, so the 23505 code is on `err.cause`. isDuplicateRefund walks
    // the cause chain; see refundGuard.ts.
    if (isDuplicateRefund(err)) return false;
    throw err;
  }
}

/**
 * The provider's `data.transactionStatus`, mapped.
 *
 * Besides the documented `success`/`pending`/`failed`, 9PSB returns the string `"404"`. The sandbox
 * returns it for every reference, including completed vends, so it maps to NOT_FOUND rather than
 * FAILED (which would refund successful purchases) or IN_PROGRESS.
 */
function normalizeStatus(raw: string): "SUCCESS" | "FAILED" | "IN_PROGRESS" | "NOT_FOUND" | "UNKNOWN" {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "success") return "SUCCESS";
  if (s === "failed") return "FAILED";
  if (s === "pending") return "IN_PROGRESS";
  if (s === "404" || s === "not found" || s === "notfound") return "NOT_FOUND";
  return "UNKNOWN";
}

/**
 * Requery the provider a few times, stopping early once it has gone silent.
 *
 * A timeout aborts the whole poll and returns IN_PROGRESS, leaving the row `processing` for the
 * reconciler. Other errors are retried, within a total wall-clock budget.
 */
const POLL_BUDGET_MS = 20_000;

/**
 * The outcome of a requery.
 *
 * `verdict` is what the row becomes. `stated` records whether the provider actually said "pending",
 * so the circuit breaker does not count a silent or "404" status endpoint as a healthy provider.
 */
interface PollOutcome {
  verdict: "SUCCESS" | "FAILED" | "IN_PROGRESS";
  /** True only if the provider explicitly reported the transaction as pending/in progress. */
  stated: boolean;
}

async function pollStatus(
  fetchStatus: (reference: string) => Promise<{ status: string }>,
  reference: string,
  attempts: number,
  delayMs: number,
  label: string,
): Promise<PollOutcome> {
  const deadline = Date.now() + POLL_BUDGET_MS;
  let stated = false;
  for (let i = 0; i < attempts; i++) {
    if (Date.now() >= deadline) {
      console.warn(`[9PsbBills] ${label} poll budget exhausted for ${reference}; leaving to the reconciler`);
      break;
    }
    await new Promise((r) => setTimeout(r, delayMs));
    try {
      const s = await fetchStatus(reference);
      const n = normalizeStatus(s.status);
      if (n === "SUCCESS" || n === "FAILED") return { verdict: n, stated };
      // An explicit "pending" counts as a health signal.
      if (n === "IN_PROGRESS") stated = true;
      /* NOT_FOUND / UNKNOWN carry no verdict, so they do not set `stated`. */
    } catch (err) {
      if (isVasTimeout(err)) {
        console.warn(
          `[9PsbBills] ${label} requery for ${reference} timed out — stopping early, the reconciler will resolve it`,
        );
        break;
      }
      /* transient provider error: keep polling */
    }
  }
  return { verdict: "IN_PROGRESS", stated };
}

async function pollTopupStatus(reference: string, attempts = 3, delayMs = 1500) {
  return pollStatus(getTopupStatus, reference, attempts, delayMs, "topup");
}

async function pollBillsStatus(reference: string, attempts = 3, delayMs = 1500) {
  return pollStatus(getBillsPaymentStatus, reference, attempts, delayMs, "bills");
}

// Orchestration: validate → vend → requery → auto-refund.

export interface DeliverBillOpts {
  kind: BillKind;
  transactionId: number;
  productKey: string;      // airtime: network name; data: `${network}:${productId}`; electricity/cable: `${provider}:${type}`
  customerId: string;      // phone number / meter number / smartcard number
  amount: number;
  walletId: number;
  refundAmount: number;
  refundNote: string;
  needsValidation: boolean; // true for electricity/cable, false for airtime/data
  itemId?: string;          // electricity/cable: itemId from GET BILLER INPUT FIELDS, when isSelectData=Y
  /**
   * Each provider's own vend code, keyed by provider name.
   *
   * Set by the cable route from the bill catalogue. `bills.ts` scopes each chain attempt to the
   * matching entry and passes it as `itemId`; the adapters never read this field.
   */
  providerItemIds?: Record<string, string>;
  /**
   * Expected cost of this vend at this provider, in naira, from the provider catalogue.
   *
   * 9PSB's VAS replies carry no price, so this is the only source for 9PSB margin.
   */
  providerCost?: number;
  emailAddress?: string;
  phoneNumber?: string;
  /**
   * Who is paying, for the security event a refund emits (`reportRefundedBill` in bills.ts).
   *
   * Optional, and no vending decision depends on it; without it the refund event has a null actor.
   */
  userId?: string;
}

export interface DeliverBillResult {
  status: "unconfigured" | "delivered" | "pending" | "refunded";
  providerRef?: string;
  token?: string;
  message?: string;
  /**
   * True when this `pending` came from silence rather than from acceptance.
   *
   * Both keep the money committed for the reconciler, but a silent provider is unhealthy and the
   * circuit breaker opens on the first one, while an accepted vend counts as a success.
   */
  indeterminate?: boolean;
}

export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  if (!psbVasEnabled) return { status: "unconfigured" };

  const reference = billReference(opts.kind, opts.transactionId);

  /**
   * Refund, and record the provider's verdict on the row.
   *
   * `message` is shown to the customer; `evidence` is what 9PSB said and goes in `provider_status`
   * for reconciliation. See bills/outcomeRecord.ts.
   */
  const doRefund = async (message: string, evidence: string): Promise<DeliverBillResult> => {
    await markBillRefunded({
      transactionId: opts.transactionId,
      provider: "psb",
      providerReference: reference,
      evidence,
      note:
        `9PSB declined ${opts.kind}/${opts.productKey} for ${reference} (${evidence}). ` +
        `Wallet refunded in full.`,
    });
    await refundOnce(opts.transactionId, opts.walletId, opts.refundAmount, opts.refundNote);
    return { status: "refunded", message };
  };

  /**
   * Book what this vend cost us against what the customer paid.
   *
   * 9PSB replies carry no price, so the cost is the catalogue figure in `opts.providerCost`; with
   * none, nothing is recorded rather than a guess. `commission` is 0 because 9PSB does not report
   * it. `customerPaid` is `refundAmount` (retail plus any convenience fee), matching the VTpass
   * caller; see billProviderCost.ts.
   */
  const captureCost = async (): Promise<void> => {
    const cost = opts.providerCost;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) return;
    await recordProviderCost({
      provider: "psb",
      kind: opts.kind,
      transactionId: opts.transactionId,
      faceValue: opts.amount,
      commission: 0,
      totalCharged: cost,
      customerPaid: opts.refundAmount,
    });
  };

  /** Settle the row as delivered and record the cost, so no success path can forget one. */
  const markDelivered = async (token?: string): Promise<DeliverBillResult> => {
    await markTx(opts.transactionId, "completed", reference);
    await captureCost();
    return { status: "delivered", providerRef: reference, ...(token ? { token } : {}) };
  };

  // Airtime / data use the TOPUP endpoints.
  if (opts.kind === "airtime" || opts.kind === "data") {
    // Checked before any request, so `unconfigured` is safe to fall back on. See `psbSellsNetwork`.
    const topupNetwork =
      opts.kind === "airtime" ? opts.productKey : opts.productKey.split(":")[0];
    if (!psbSellsNetwork(topupNetwork)) {
      console.log(
        `[9PsbBills] ${opts.kind} ${reference} — 9PSB does not sell "${topupNetwork}", ` +
          `reporting unconfigured so the chain can try another provider`,
      );
      return { status: "unconfigured" };
    }

    // `flw:` plan ids are Flutterwave bundles served by dataPlans.ts when 9PSB's catalogue fails.
    // 9PSB would reject them and refund, which stops the chain, so report `unconfigured` unsent.
    if (opts.kind === "data" && isFlutterwaveTaggedPlanId(opts.productKey.split(":").slice(1).join(":"))) {
      console.log(
        `[9PsbBills] data ${reference} — "${opts.productKey}" is a Flutterwave bundle, ` +
          `reporting unconfigured without attempting a vend so the chain reaches Flutterwave`,
      );
      return { status: "unconfigured" };
    }

    // 9PSB topup wants an 11-digit `0XXXXXXXXXX`, so `+234…` and 10-digit forms are normalised.
    // A value that cannot be normalised is sent as-is and 9PSB rejects it.
    const recipientNumber = normalizeNgPhone(opts.customerId) ?? opts.customerId;
    await stampProviderReference(opts.transactionId, reference);
    try {
      let vr;
      if (opts.kind === "airtime") {
        vr = await purchaseAirtime({
          phoneNumber: recipientNumber,
          network: opts.productKey,
          amount: opts.amount,
          transactionReference: reference,
        });
      } else {
        const [network, productId] = opts.productKey.split(":");
        if (!network || !productId) throw new Error(`9PSB data: malformed productKey "${opts.productKey}", expected "network:productId"`);
        vr = await purchaseData({
          phoneNumber: recipientNumber,
          network,
          productId,
          amount: opts.amount,
          transactionReference: reference,
        });
      }
      const status = normalizeStatus(vr.status);
      if (status === "SUCCESS") {
        return markDelivered();
      }
      if (status === "FAILED") {
        return doRefund(
          "This top-up did not go through. Your wallet has been refunded.",
          `TOPUP declined: ${String(vr.status)}`,
        );
      }

      const poll = await pollTopupStatus(reference);
      if (poll.verdict === "SUCCESS") {
        return markDelivered();
      }
      if (poll.verdict === "FAILED") {
        return doRefund(
          "This top-up did not go through. Your wallet has been refunded.",
          `TOPUP requery returned ${poll.verdict}`,
        );
      }
      await markTx(opts.transactionId, "processing", reference);
      // Only a stated IN_PROGRESS counts as healthy. NOT_FOUND/UNKNOWN (the VAS host answers "404"
      // for every reference) are treated as silence by the circuit breaker.
      return { status: "pending", providerRef: reference, indeterminate: !poll.stated };
    } catch (err: any) {
      /*
       * A stated verdict (responseCode 300 FAILED, or a 4xx) means nothing was vended, so refund
       * now. Only silence (timeout, socket failure, 500) is requeried, since the vend may have landed.
       * 401/403 reject our credentials or account, not the customer, so they report `unconfigured`
       * and the chain tries the next provider. See isVasProviderFault.
       */
      if (isVasProviderFault(err)) {
        console.warn(
          `[9PsbBills] ${opts.kind} ${reference} — provider refused the request ` +
            `(responseCode ${vasResponseCode(err)}). Reporting unconfigured so the chain can ` +
            `try the next provider; no vend was attempted.`,
        );
        return {
          status: "unconfigured",
          message: `9PSB refused the request (responseCode ${vasResponseCode(err)})`,
        };
      }

      if (isVasDefinitiveFailure(err)) {
        // Never recorded at 9PSB, so nothing vended and the next provider may try (topupNeverRecorded).
        if (await topupNeverRecorded(reference, err)) {
          console.warn(`[9PsbBills] ${opts.kind} ${reference} refused and unrecorded by 9PSB — trying next provider`);
          return { status: "unconfigured", message: err?.message };
        }
        console.warn(
          `[9PsbBills] ${opts.kind} ${reference} rejected by provider ` +
            `(responseCode ${vasResponseCode(err)}) — refunding immediately`,
        );
        return doRefund(
          "This top-up did not go through. Your wallet has been refunded in full.",
          `TOPUP rejected: responseCode ${vasResponseCode(err)}` +
            (err?.message ? ` — ${err.message}` : ""),
        );
      }

      // Captured before the requery, which has its own timeout. See `indeterminate` on DeliverBillResult.
      const silent = isVasTimeout(err);
      const poll = await pollTopupStatus(reference, 2, 1500);
      if (poll.verdict === "SUCCESS") {
        return markDelivered();
      }
      if (poll.verdict === "FAILED") {
        return doRefund(
          "This top-up did not go through. Your wallet has been refunded.",
          `TOPUP requery returned ${poll.verdict} after provider ${silent ? "timeout" : "error"}`,
        );
      }
      // Uncertain outcome: park for the reconciler. Indeterminate unless 9PSB stated it is in progress.
      await markTx(opts.transactionId, "processing", reference);
      return { status: "pending", providerRef: reference, indeterminate: silent || !poll.stated };
    }
  }

  // Electricity / cable use the BILLS PAYMENT endpoints.
  const billerId = await resolveBillerId(opts.kind, opts.productKey);
  if (!billerId) {
    // A configuration fault that needs a human, so it is logged at error level with the fix.
    console.error(
      `[9PsbBills] ${opts.kind} "${opts.productKey}" (tx ${opts.transactionId}) — no 9PSB biller id: ` +
        `absent from bank_controls['${PRODUCT_MAP_KEY}'] and unmatched in 9PSB's live catalogue. ` +
        `Reporting unconfigured with nothing sent, so the chain tries the next provider. Fix by ` +
        `mapping it under PUT /api/admin/bills/mapping, or check GET /api/admin/bills/catalog to see ` +
        `what 9PSB is actually publishing for this kind.`,
    );
    return { status: "unconfigured" };
  }

  // 9PSB requires `itemId` (see `resolveBillsItemId`). Resolved before any request so a missing one
  // is `unconfigured` with nothing sent.
  const itemId = await resolveBillsItemId(opts.kind, billerId, opts);
  if (!itemId) return { status: "unconfigured" };

  /*
   * 9PSB requires `customerPhone` to be a valid Nigerian number and rejects a smartcard or meter
   * number with a 400, which refunds and stops the chain. With no valid phone this reports
   * `unconfigured` before any request.
   */
  const customerPhone = normalizeNgPhone(opts.phoneNumber ?? "");
  if (!customerPhone) {
    console.error(
      `[9PsbBills] ${opts.kind} ${reference}: no valid Nigerian phone number for the account holder ` +
        `(got ${JSON.stringify(opts.phoneNumber ?? null)}). 9PSB requires one and rejects the ` +
        `smartcard/meter id, so reporting unconfigured instead of sending a value it will refuse.`,
    );
    return { status: "unconfigured", message: "No valid customer phone number for 9PSB bills payment." };
  }

  /*
   * `/billspayment/validate` is a lookup and moves no money, so any failure of it is reported as
   * `unconfigured` and the chain tries the next provider. 9PSB's sandbox has no test meters and
   * rejects every meter with 400 "Invalid Account number". Sandbox test values are in
   * docs/bill-sandbox-test-data.md. Once `initiateBillsPayment` is called, the usual refund rules apply.
   */
  let validated: Awaited<ReturnType<typeof validateBillerInputs>>;
  try {
    validated = await validateBillerInputs({
      billerId,
      customerId: opts.customerId,
      itemId,
      amount: opts.amount,
    });
  } catch (err: any) {
    console.warn(
      `[9PsbBills] ${opts.kind} validation refused by 9PSB for ${billerId}/${opts.customerId} ` +
        `(responseCode ${vasResponseCode(err) ?? "none"}: ${err?.message}) — nothing was sent to the ` +
        `payment endpoint, so reporting unconfigured and letting the chain try the next provider.`,
    );
    return { status: "unconfigured", message: err?.message };
  }

  await stampProviderReference(opts.transactionId, reference);
  try {
    const vr = await initiateBillsPayment({
      customerId: opts.customerId,
      billerId,
      itemId,
      customerPhone,
      customerName: validated.customerName,
      otherField: validated.otherField,
      amount: opts.amount,
      transactionReference: reference,
    });

    const status = normalizeStatus(vr.status);
    if (status === "SUCCESS") {
      return markDelivered(vr.token);
    }
    if (status === "FAILED") {
      return doRefund(
        "This payment did not go through. Your wallet has been refunded.",
        `PAY declined: ${String(vr.status)}`,
      );
    }

    const poll = await pollBillsStatus(reference);
    if (poll.verdict === "SUCCESS") {
      return markDelivered();
    }
    if (poll.verdict === "FAILED") {
      return doRefund(
        "This payment did not go through. Your wallet has been refunded.",
        `PAY requery returned ${poll.verdict}`,
      );
    }
    await markTx(opts.transactionId, "processing", reference);
    // Only a provider-stated IN_PROGRESS is a success signal, as in the topup branch.
    return { status: "pending", providerRef: reference, indeterminate: !poll.stated };
  } catch (err: any) {
    // Same rules as the topup branch: 401/403 are `unconfigured`, a stated verdict refunds now,
    // and silence is requeried.
    if (isVasProviderFault(err)) {
      console.warn(
        `[9PsbBills] ${opts.kind} ${reference} — provider refused the request ` +
          `(responseCode ${vasResponseCode(err)}). Reporting unconfigured so the chain can try ` +
          `the next provider; no vend was attempted.`,
      );
      return {
        status: "unconfigured",
        message: `9PSB refused the request (responseCode ${vasResponseCode(err)})`,
      };
    }

    if (isVasDefinitiveFailure(err)) {
      console.warn(
        `[9PsbBills] ${opts.kind} ${reference} rejected by provider ` +
          `(responseCode ${vasResponseCode(err)}) — refunding immediately`,
      );
      return doRefund(
        "We could not complete this payment. Your wallet has been refunded.",
        `PAY rejected: responseCode ${vasResponseCode(err)}` +
          (err?.message ? ` — ${err.message}` : ""),
      );
    }

    // A timeout means 9PSB never answered. See `indeterminate` on DeliverBillResult.
    const silent = isVasTimeout(err);
    const poll = await pollBillsStatus(reference, 2, 1500);
    if (poll.verdict === "SUCCESS") {
      return markDelivered();
    }
    if (poll.verdict === "FAILED") {
      return doRefund(
        "This payment did not go through. Your wallet has been refunded.",
        `PAY requery returned ${poll.verdict} after provider ${silent ? "timeout" : "error"}`,
      );
    }
    await markTx(opts.transactionId, "processing", reference);
    return { status: "pending", providerRef: reference, indeterminate: silent || !poll.stated };
  }
}

// Reconciliation worker. It only requeries rows owned by 9PSB (`bill_provider = 'psb'`) or legacy
// rows with no owner.

const BILL_TYPES: BillKind[] = ["airtime", "data", "electricity", "cable"];

/**
 * How long a `processing` bill may go unconfirmed before a human is asked about it.
 *
 * Past the deadline a live row stays `processing` and is flagged `reconciliation_status = REQUIRED`
 * with a note. It is never refunded automatically, because only a stated FAILED may move money and
 * an unconfirmed vend may have been delivered. Sandbox may refund instead; see
 * `sandboxRefundsUnresolved`. The sandbox window is shorter because a late production callback can
 * still settle within the day.
 */
const SANDBOX_TERMINAL_MS = parseInt(process.env.PSB_VAS_SANDBOX_STUCK_MS ?? "1800000", 10); // 30 min
const PRODUCTION_ESCALATE_MS = 24 * 60 * 60 * 1000;

/** Sandbox testing refunds an unconfirmed vend after the deadline; live never does. */
export function sandboxRefundsUnresolved(sandbox: boolean): boolean {
  if (!sandbox) return false;
  if ((process.env.PROVIDER_ENV ?? "").trim().toLowerCase() === "live") return false;
  return (process.env.SANDBOX_REFUND_UNRESOLVED_BILLS ?? "true").trim().toLowerCase() !== "false";
}

export async function reconcilePendingBills(): Promise<void> {
  const now = Date.now();
  const olderThan = new Date(now - 3 * 60 * 1000);
  const sandbox = vasSandboxMode();
  const terminalAfterMs = sandbox ? SANDBOX_TERMINAL_MS : PRODUCTION_ESCALATE_MS;
  const escalateBefore = new Date(now - terminalAfterMs);

  const canRequeryProvider = psbVasRecoveryEnabled ?? psbVasEnabled;
  const stale = canRequeryProvider
    ? await db.select().from(transactions).where(and(
    eq(transactions.status, "processing"),
    inArray(transactions.type, BILL_TYPES as unknown as string[]),
    lt(transactions.createdAt, olderThan),
    /*
     * Only rows this provider owns, or legacy rows with a NULL `bill_provider`, which would
     * otherwise never be reconciled. Another provider's row must not be requeried here: a
     * "not found" from 9PSB on it could reach the refund branch.
     */
    or(isNull(transactions.billProvider), eq(transactions.billProvider, "psb")),
  ))
    : [];
  // No early return here: the self-heal pass below must run even when nothing is pending.
  if (stale.length) {
    console.log(`[9PsbBillRecon] Checking ${stale.length} pending bill transaction(s)`);
  }

  for (const tx of stale) {
    // Backoff is shared with the other providers' reconcilers and applied here, in code, because it
    // rations the provider call rather than the read.
    // Sandbox: a purchase past its deadline gets its final check now rather than waiting out the
    // backoff, so the customer is refunded within the window instead of hours later.
    const sandboxOverdue = sandboxRefundsUnresolved(sandbox) && !!tx.createdAt && new Date(tx.createdAt) < escalateBefore;
    if (!isRequeryDue(tx) && !sandboxOverdue) {
      console.log(
        `[9PsbBillRecon] tx ${tx.id} not due yet — ${describeBackoff(tx)}`,
      );
      continue;
    }
    try {
      const kind = tx.type as BillKind;
      const storedReference = String(tx.gatewayTransactionReference ?? "").trim();
      const reference = storedReference
        ? storedReference.replace(/^PPY-/i, "").toUpperCase()
        : legacyBillReference(kind, tx.id);
      if (
        transactionIdFromBillReference(reference) !== tx.id ||
        billKindFromReference(reference) !== kind
      ) {
        console.error(
          `[9PsbBillRecon] REFUSED tx ${tx.id}: stored reference ${JSON.stringify(storedReference)} ` +
            `does not identify this ${kind} transaction. Manual reconciliation required.`,
        );
        continue;
      }
      const isTopup = kind === "airtime" || kind === "data";
      const s = isTopup ? await getTopupStatus(reference) : await getBillsPaymentStatus(reference);
      const status = normalizeStatus(s.status);

      // Record every requery and its answer before interpreting it. The SQL increment keeps
      // concurrent passes from losing a count.
      await db
        .update(transactions)
        .set({
          lastRequeryAt: new Date(),
          requeryAttempts: sql`${transactions.requeryAttempts} + 1`,
          providerStatus: s.status || status,
        })
        .where(eq(transactions.id, tx.id))
        .catch((err: any) =>
          console.warn(`[9PsbBillRecon] could not record requery for tx ${tx.id}: ${err?.message}`),
        );

      if (status === "SUCCESS") {
        await db.update(transactions).set({ status: "completed" })
          .where(and(eq(transactions.id, tx.id), eq(transactions.status, "processing")));
        console.log(`[9PsbBillRecon] Bill tx ${tx.id} confirmed SUCCESS → completed`);
        if (tx.type === "airtime" || tx.type === "data") {
          const { awardBillCashbackSafely } = await import("./cashback/engine.js");
          awardBillCashbackSafely(tx.id);
        }
      } else if (status === "FAILED") {
        // The conditional claim ensures a concurrent sweep and a late confirmation produce one refund.
        const claimed = await claimBillRefund({
          transactionId: tx.id,
          provider: "psb",
          evidence: s.status || status,
          note:
            `9PSB reported ${s.status || status} on requery of ${tx.type} #${tx.id}. ` +
            `Wallet refunded in full by the reconciler.`,
        });
        if (claimed && tx.fromWalletId) {
          const did = await refundOnce(tx.id, tx.fromWalletId, Number(tx.amount), autoRefundNote(tx));
          console.log(`[9PsbBillRecon] Bill tx ${tx.id} FAILED → refunded=${did}`);
        }
      } else if (tx.createdAt && new Date(tx.createdAt) < escalateBefore && sandboxRefundsUnresolved(sandbox)) {
        /*
         * Sandbox only: an unconfirmed vend past the deadline is refunded, since the sandbox vends
         * nothing real. Live uses the human review below. Disable with
         * SANDBOX_REFUND_UNRESOLVED_BILLS=false.
         */
        const claimed = await claimBillRefund({
          transactionId: tx.id,
          provider: "psb",
          evidence: s.status || status,
          note:
            `9PSB sandbox gave no verdict within ${Math.round(terminalAfterMs / 60000)}m ` +
            `(last status: ${s.status || status}). Refunded automatically because sandbox vends nothing real.`,
        });
        if (claimed && tx.fromWalletId) {
          await db
            .update(transactions)
            .set({ reconciliationStatus: RECONCILIATION_RESOLVED })
            .where(eq(transactions.id, tx.id));
          const did = await refundOnce(
            tx.id,
            tx.fromWalletId,
            Number(tx.amount),
            sandboxRefundNote(tx),
          );
          console.log(`[9PsbBillRecon] Sandbox bill tx ${tx.id} unconfirmed after the deadline → refunded=${did}`);
        }
      } else if (tx.createdAt && new Date(tx.createdAt) < escalateBefore) {
        // Unresolved past the SLA: flag for reconciliation, never refund. A 9PSB vend can take
        // 18-45 seconds and still succeed, so silence is not a failure. The row stays `processing`.
        const claimed = await db
          .update(transactions)
          .set({
            reconciliationStatus: RECONCILIATION_REQUIRED,
            providerStatus: s.status || status,
            reconciliationNote:
              `9PSB gave no definitive verdict within ` +
              `${Math.round(terminalAfterMs / 60000)}m (last provider status: ${s.status || status}). ` +
              `The vend may have been delivered — confirm with 9PSB before refunding.`,
          })
          // Only unflagged `processing` rows, so a concurrent pass keeps the first note.
          .where(
            and(
              eq(transactions.id, tx.id),
              eq(transactions.status, "processing"),
              isNull(transactions.reconciliationStatus),
            ),
          )
          .returning({ id: transactions.id });
        if (claimed.length) {
          console.error(
            `[9PsbBillRecon] RECONCILIATION REQUIRED: bill tx ${tx.id} (${tx.type}) unresolved after ` +
              `${Math.round(terminalAfterMs / 60000)}m — provider status "${s.status || status}". ` +
              `NOT refunded: no definitive failure, so the vend may have landed.`,
          );
        }
      }
    } catch (err: any) {
      console.error(`[9PsbBillRecon] Error reconciling bill tx ${tx.id}: ${err?.message}`);
    }
  }

  /*
   * Self-heal pass, run on every sweep: a row marked `refunded` with no matching `REFUND-<id>`
   * credit means the status write landed and the money did not. flutterwave-bills.ts has no
   * equivalent pass yet.
   */
  try {
    const rows: any = await db.execute(sql`
      SELECT t.id, t.from_wallet_id AS "fromWalletId", t.amount, t.type
      FROM transactions t
      WHERE t.status = 'refunded'
        AND t.type IN ('airtime','data','electricity','cable')
        AND NOT EXISTS (
          SELECT 1 FROM transactions r
          WHERE r.type = 'bill_refund'
            AND r.gateway_transaction_reference = 'REFUND-' || t.id::text
        )
    `);
    const list: any[] = rows?.rows ?? rows ?? [];
    for (const tx of list) {
      if (!tx.fromWalletId) continue;
      const did = await refundOnce(Number(tx.id), Number(tx.fromWalletId), Number(tx.amount), autoRefundNote(tx));
      if (did) console.log(`[9PsbBillRecon] Self-healed missing refund credit for bill tx ${tx.id}`);
    }
  } catch (err: any) {
    console.error(`[9PsbBillRecon] Self-heal pass error: ${err?.message}`);
  }
}

/**
 * Production prerequisites: PSB_VAS_API_KEY, PSB_VAS_SECRET_KEY and PSB_VAS_DEBIT_ACCOUNT in the
 * app secret; real billerIds in `bills_product_map_9psb` via setProductMap(); the data flow passing
 * `${network}:${productId}` from getDataPlans(); and one sandbox airtime, data and electricity
 * transaction verified end to end.
 */


/**
 * Who does this meter / smartcard belong to? Lets the customer confirm a name before paying.
 *
 * `ok` names the customer; `not_found` means 9PSB answered and has no such customer (probably a
 * typo); `unsupported` means there is nothing to ask; `unavailable` means the lookup failed.
 * Only `not_found` should warn the customer, and none of them block payment. Never throws.
 */
export type VerifyCustomerResult =
  | { status: "ok"; customerName: string; detail?: string }
  | { status: "not_found" }
  | { status: "unsupported" }
  | { status: "unavailable"; reason: string };

export async function verifyBillerCustomer(opts: {
  kind: "electricity" | "cable";
  /** The same `${provider}:${type}` product key the payment uses. */
  productKey: string;
  /** Meter number or smartcard / IUC number. */
  customerId: string;
  itemId?: string;
  /** What the customer intends to pay, if known. Otherwise `IDENTITY_PROBE_AMOUNT` is sent. */
  amount?: string;
}): Promise<VerifyCustomerResult> {
  if (!psbVasEnabled) return { status: "unsupported" };

  const billerId = await resolveBillerId(opts.kind, opts.productKey);
  if (!billerId) return { status: "unsupported" };

  // 9PSB refuse `validate` without an itemId. The electricity app sends only the product key, so
  // the vend type is derived here (which also covers installed app versions). Cable passes its own.
  const itemId = opts.itemId?.trim() || (opts.kind === "electricity" ? psbMeterItemId(opts.productKey) ?? undefined : undefined);

  try {
    const validated = await validateBillerInputs({
      billerId,
      customerId: opts.customerId,
      itemId,
      // 9PSB electricity billers answer 400 "amount is required" without one. Only the name and
      // address are read back; any echoed amount is ignored and nothing is charged.
      amount: intendedAmount(opts.amount) ?? IDENTITY_PROBE_AMOUNT,
    });

    const name = String(validated.customerName ?? "").trim();
    if (!name) {
      // The provider answered and named nobody, which is what a mistyped number looks like.
      return { status: "not_found" };
    }
    const detail = String(validated.otherField ?? "").trim();
    return { status: "ok", customerName: name, detail: detail || undefined };
  } catch (err: any) {
    /*
     * A malformed request (also a 400) is our bug, so it is `unsupported` and the next provider is
     * asked. Any other definitive rejection is `not_found`. Timeouts, 500s and socket failures are
     * `unavailable`.
     */
    if (isVasMalformedRequest(err)) {
      console.error(
        `[PsbBills] 9PSB refused our ${opts.kind} verification as malformed — this is our bug, not ` +
          `the customer's, and the lookup has been handed to the next provider: ${err?.message}`,
      );
      return { status: "unsupported" };
    }
    if (isVasDefinitiveFailure(err)) return { status: "not_found" };
    return { status: "unavailable", reason: err?.message ?? "Verification is unavailable" };
  }
}

/**
 * True when 9PSB refused a top-up and its status endpoint has no record of the reference, so
 * nothing was vended and the next provider may try. The sandbox answers `300 V001` this way for
 * some numbers. Any doubt (duplicate reference, requery error, pending or successful status)
 * returns false and the caller refunds.
 */
export async function topupNeverRecorded(reference: string, err: unknown): Promise<boolean> {
  const message = String((err as { message?: string } | null)?.message ?? "");
  if (/duplicate/i.test(message)) return false;
  try {
    const status = await getTopupStatus(reference);
    return /not\s*found/i.test(status.description) && normalizeStatus(status.status) !== "SUCCESS";
  } catch {
    return false;
  }
}
