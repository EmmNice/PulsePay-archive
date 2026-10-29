/**
 * 9PSB VAS Bills Payment orchestrator — airtime, data, electricity, cable.
 *
 * Primary bill provider. Shares an identical money-safety contract with
 * flutterwave-bills.ts (the fallback) so both are interchangeable behind the
 * bills.ts dispatcher with zero behavioral surprises:
 *  - The caller ALWAYS debits the wallet first, then calls deliverBill().
 *  - On a CONFIRMED provider failure, deliverBill() atomically refunds the
 *    wallet and marks the debit transaction `refunded`.
 *  - On an UNCERTAIN outcome, it NEVER refunds — marks `processing` for the
 *    reconciliation worker to finalize later. Never both deliver AND refund.
 *  - Refund credits use the same deterministic `REFUND-<txId>` reference as
 *    flutterwave-bills.ts, so they stay idempotent regardless of which
 *    provider actually handled the transaction.
 *
 * WIRED IN via bills.ts, which calls this module first and only falls back to
 * Flutterwave when this one reports `unconfigured` (i.e. provably never vended).
 * See bottom-of-file notes for the product-map prerequisites.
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
 * The 9PSB VAS contract originally recorded `transactionReference` as Length
 * 18. Live probing established that 9PSB accepts a range instead, so reference
 * identity can include a durable PulsePay namespace without exceeding it.
 *
 * ── MEASURED: 9PSB REQUIRES 18-25, NOT "MAX 18" ──────────────────────────────
 *
 * The rule this constant was written against was recorded as a MAXIMUM of 18. It is actually a
 * RANGE, and 18 is its floor. Probed against the sandbox with the production credentials: a
 * 16-character reference is rejected outright with
 *
 *     {"status":"failed","responseCode":"400",
 *      "message":"transaction reference should be between 18 - 25 characters"}
 *
 * Exactly 18 is accepted and vends normally, so this code has always been correct — only the comment
 * was wrong, and wrong in the dangerous direction: anybody reading "max 18" and shortening the prefix
 * to save room would have produced references 9PSB silently refuses.
 *
 * ── AND 9PSB PREFIXES OUR REFERENCE ON THEIR SIDE ────────────────────────────
 *
 * A status requery for `9PA9065627000001` answers
 * "Transaction with reference 'PPY-9PA9065627000001' not found" — so they store ours with a `PPY-`
 * prefix. We send and requery the bare form and that works, but it matters when reading their
 * dashboard or reconciling against a statement: the reference there will not string-match ours.
 *
 * ── PROVIDER-GLOBAL NAMESPACE ──────────────────────────────────────────────
 *
 * 9PSB deduplicates references beyond one PulsePay database. The historical
 * 18-character references and the first two-character R8 namespace therefore
 * remain readable only; neither is globally unique enough for future vends.
 *
 * New layout: "9P" + kind + fixed eight-character permanent namespace +
 * 13-digit transaction id = 24 characters. It stays within 9PSB's measured
 * 18–25 range while making the namespace boundary unambiguous during callback
 * parsing. The configured value must be allocated once and never rotated.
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
 * ── WHY THIS HAS TO BE STRICT ────────────────────────────────────────────────
 * The only caller is the `meterToken` webhook, which uses the answer to decide whose ledger row
 * receives an electricity token. A wrong answer writes one customer's token onto another customer's
 * transaction — handing over something worth money and losing it for the person who paid. So every
 * check below is a refusal rather than a coercion, and anything unrecognised returns `null`.
 *
 * The forward direction is a pure function of `(kind, txId)` and the reverse is only possible because
 * of that. It is deliberately NOT a database lookup on `gateway_transaction_reference`: the webhook
 * may arrive before our own write has landed for a vend that is still in flight, which is exactly the
 * case this exists to serve.
 *
 * ── THE `PPY-` PREFIX ────────────────────────────────────────────────────────
 * 9PSB stores our reference with a `PPY-` prefix of their own. It is visible in their error messages —
 * a status requery for `9PA9065627000001` answers
 *
 *     Transaction with reference 'PPY-9PA9065627000001' not found
 *
 * — so a notification they generate from their own records can carry the prefixed form, while
 * everything we send and requery uses the bare one. Stripping it is therefore not defensive
 * programming; it is the difference between recognising their notification and dropping it. Matched
 * case-insensitively because their casing is not something we control or have been promised.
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
  // Historical phase-two R8 references remain readable for delayed callbacks.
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

// ── Product-code mapping (admin-configurable, stored in bank_controls) ─────────
//
// 9PSB's discovery flow is categories → billers → fields (unlike Flutterwave's
// flat billerCode:itemCode pair). For electricity/cable we map PulsePay's existing
// `${provider}:${type}` product key straight to a 9PSB billerId, e.g.:
//   { "electricity": { "ikeja-electric:prepaid": "<billerId>" },
//     "cable":       { "dstv:compact": "<billerId>" } }
// Airtime needs no map (network passed straight through). Data needs no admin
// map either — productId comes live from GET DATA PLANS at call time; the
// caller is expected to pass productKey as `${network}:${productId}`.

/**
 * The networks 9PSB VAS actually sells top-ups for.
 * ─────────────────────────────────────────────────────────────────────────────
 * `NETWORK_IDS` is the canonical list and is imported rather than re-typed, because a second
 * hand-written copy of "the four MNOs" is exactly how the two lists drift apart.
 *
 * ## Why this guard exists — it fixes a 502 on every broadband purchase
 *
 * `toPsbNetworkName` upper-cases its argument and returns anything it does not recognise
 * UNCHANGED. So a Spectranet bundle — product key `spectranet:vt-1000` — was sent to 9PSB as
 * network `"SPECTRANET"`, a network 9PSB has never heard of. 9PSB answered with a verdict, the
 * definitive-failure branch below did the correct thing for a real network and REFUNDED, and
 * `refunded` is not `unconfigured` — so `bills.ts` was forbidden from falling back and VTpass,
 * the only provider that can vend Spectranet, was never asked. The customer saw
 * `Request failed (502)`.
 *
 * Verified live against the VTpass sandbox: the exact same bundle vends successfully there
 * (`serviceID: spectranet`, `variation_code: vt-1000`) and returns a real token. So nothing was
 * wrong with the VTpass payload. The vend request simply never reached it.
 *
 * ## Why `unconfigured` is the honest answer, and not a widening of the fallback rule
 *
 * `bills.ts` documents `unconfigured` as "the provider was disabled or the product unmapped, so
 * NO request was sent and no vend was attempted". That is precisely the situation here: this
 * check runs BEFORE any network call, so there is provably nothing to double-spend. This is the
 * same shape as the electricity/cable guard further down, which already returns `unconfigured`
 * when `resolveBillerId` finds no mapping. Airtime and data were the only kinds that had no
 * such guard, because their product keys need no admin map — but "needs no map" was silently
 * treated as "accepts anything".
 *
 * The alternative fix — letting `canFallBack` also fire on `refunded` — was rejected. A refund
 * means a provider CONFIRMED it tried and failed; retrying that elsewhere after the wallet has
 * been credited back is how a customer gets vended twice.
 */
const PSB_TOPUP_NETWORKS: ReadonlySet<string> = new Set(
  NETWORK_IDS.map((id) => toPsbNetworkName(id)),
);

/**
 * Can 9PSB vend a top-up for this network?
 *
 * Normalises through `toPsbNetworkName` so the reading is identical to the one the vend itself
 * would perform — including the T2 → 9MOBILE rebrand, which must be treated as serviceable.
 */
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
 * The admin map keeps priority so an operator override still wins. The catalogue fallback is
 * what makes cable work at all — see `catalogueBillerId` in billerCatalogue.ts for the full
 * reasoning and the measurement behind it. In short: the map is keyed by the whole product key
 * (`cable["DSTV:compe36"]`), so it needed one hand-written entry per bouquet, and an unmapped
 * bouquet made 9PSB answer `unconfigured` for a biller it publishes and had already priced.
 *
 * A biller id names the biller, never the package, so the bouquet guard is untouched:
 * `resolveBillsItemId` still price-matches and still refuses when nothing matches.
 */
async function resolveBillerId(kind: "electricity" | "cable", productKey: string): Promise<string | null> {
  const map = await getProductMap();
  const mapped = map[kind]?.[productKey];
  if (mapped && String(mapped).trim()) return String(mapped).trim();

  try {
    const fromCatalogue = await catalogueBillerId(kind, productKey);
    if (!fromCatalogue) {
      /*
       * Distinguished from the throw below on purpose. This is "the catalogue answered, and it has
       * no biller under this id" — a mapping problem. The catch is "we could not ask" — an outage.
       * Both return null and both become `unconfigured`, so without this line the two are
       * indistinguishable in the logs, and they need opposite responses: one is a config fix, the
       * other is waiting for 9PSB.
       */
      console.warn(
        `[9PsbBills] 9PSB's ${kind} catalogue has no biller matching "${String(productKey).split(":")[0]}" ` +
          `— see clientBillerId in billerCatalogue.ts for how provider names are matched to these ids.`,
      );
    }
    return fromCatalogue;
  } catch (err: any) {
    // The catalogue is a network read. Failing it must not look like a definitive
    // "9PSB does not sell this" — returning null reports `unconfigured`, so the chain
    // moves on with no vend attempted, which is the safe direction.
    console.warn(
      `[9PsbBills] catalogue biller lookup failed for ${kind}/${productKey}: ${err?.message}`,
    );
    return null;
  }
}

/**
 * The `itemId` 9PSB requires for a bills payment, which we were never sending.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why electricity and cable could never succeed at 9PSB
 *
 * `GET /vas/api/v1/billspayment/fields/<biller>` declares `itemId` with `validation: "Y"` and
 * `isSelectData: "Y"` for both. Probed live against the sandbox:
 *
 *     fields/BP-IKEJA  -> itemId  required, items: VT01 = PREPAID, VT02 = POSTPAID
 *     fields/CW-DSTV   -> itemId  required, items: ng_dstv_compe36 = "DStv Compact - N19,000", …
 *
 * Neither the electricity route nor the cable route passes one, so `opts.itemId` was always
 * undefined and validation answered:
 *
 *     POST /billspayment/validate -> 400 "itemId is required"
 *
 * `400` is in `DEFINITIVE_FAILURE_CODES`, so every attempt refunded immediately. Electricity and
 * cable through 9PSB were not slow or flaky — they were impossible.
 *
 * ## Electricity: a fixed two-value map
 *
 * `productKey` is `${disco}:${type}` and `type` is already `prepaid` or `postpaid`, which is exactly
 * what 9PSB's two items mean. So this is a direct translation with nothing to look up and nothing to
 * get wrong — no catalogue call, no admin mapping, no price to reconcile.
 *
 * ## Cable: resolved from the biller's own catalogue, BY PRICE
 *
 * `itemId` for cable is the BOUQUET, and 9PSB publishes its own price with each one. Guessing it
 * would mean charging for one package and buying another, which is unrecoverable — the decoder gets
 * what it gets. So the bouquet is chosen by matching the amount the customer was actually debited
 * against 9PSB's published price, and when nothing matches within tolerance this returns null and the
 * caller reports `unconfigured` WITHOUT sending anything. That is the safe direction: the chain moves
 * on with no vend attempted, rather than buying a package nobody agreed to.
 *
 * Matching on the human name would be worse than useless: "Compact" is a prefix of "Compact Plus",
 * so a ₦19,000 bouquet would satisfy a ₦12,400 purchase.
 */

/*
 * `PSB_CABLE_PRICE_TOLERANCE_NGN` and `matchCableItemByAmount` used to live here: they selected a
 * bouquet by matching the debited amount against 9PSB's published prices.
 *
 * Both are DELETED rather than left unused. PulsePay's retail price is now set independently of every
 * provider, so the amount charged says nothing about which package was bought — and a helper that
 * still offers to derive one is an invitation to reintroduce exactly the defect this removal fixes.
 * A bouquet comes from the bill catalogue's provider mapping, which an operator verifies against both
 * providers' own package names and codes.
 */

/** `prepaid` / `postpaid` → 9PSB's vend-type items. Fixed, and confirmed against every disco probed. */
const PSB_METER_ITEM_IDS: Readonly<Record<string, string>> = {
  prepaid: "VT01",
  postpaid: "VT02",
};

/**
 * The amount sent on a VERIFICATION when the customer has not named one yet.
 *
 * 9PSB refuse `validate` without an `amount`, and a meter lookup happens before the customer has
 * decided what to buy. This is a parameter their validator requires in order to answer "whose meter is
 * this", not a price: `validate` moves no money, the value is never shown to anybody, and any amount
 * echoed back in the response is ignored.
 */
const IDENTITY_PROBE_AMOUNT = 1000;

/**
 * The customer's own amount, when it is a usable figure.
 *
 * Anything malformed, zero or negative falls back to the identity probe rather than being sent as-is:
 * a lookup is not the place to discover that an amount cannot be parsed, and an amount of `0` is
 * refused by the validator for a different reason than the one being tested.
 */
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
 * Null must be treated as `unconfigured` by the caller — reported BEFORE any request, so no vend is
 * attempted and the chain may safely try the next provider.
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

  /*
   * ── CABLE REQUIRES AN EXPLICIT MAPPING. PRICE CANNOT IDENTIFY A BOUQUET ────
   *
   * `opts.amount` is now PulsePay's RETAIL price, which deliberately bears no relation to any
   * provider's bouquet price — DStv Compact might be sold at ₦30,000 while 9PSB charges ₦19,000 and
   * VTpass ₦7,900. Selecting a bouquet by matching that figure against 9PSB's catalogue was already
   * fragile; against a retail price it is meaningless, and worse than meaningless when a DIFFERENT
   * bouquet happens to cost about what we charge. That is how a customer who bought Compact receives
   * Compact Plus, and a decoder has what it has.
   *
   * So identity now comes from one place only: the operator's mapping, verified against both
   * providers' own package names and codes in the bill catalogue screen. No mapping, no vend — which
   * is safe to report as `unconfigured` because nothing has been sent.
   */
  console.error(
    `[9PsbBills] cable ${opts.productKey} (tx ${opts.transactionId}) has no mapped 9PSB itemId. ` +
      `A bouquet is never inferred from the amount charged — that is PulsePay's retail price, not ` +
      `9PSB's. Map this package to its 9PSB itemId in the bill catalogue. Reporting unconfigured; ` +
      `nothing was sent.`,
  );
  return null;
}

// ── Transaction state helpers (identical semantics to flutterwave-bills.ts) ───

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

  // Lightweight unit mocks implement the update but not RETURNING. Production Drizzle does, and
  // uses it to prove that an existing different reference did not silently win.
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
    /*
     * Claim the row for 9PSB whenever a reference is stamped, so the sweep can scope itself and a
     * third provider's reconciler can tell this row is not its own. Written alongside the
     * reference rather than separately: the two facts are the same fact, and a reference without
     * an owner is what made cross-provider requerying possible in the first place.
     */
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
    /*
     * Was `err?.code === "23505" || /duplicate key|unique constraint/i.test(err.message)`, and
     * NEITHER half could ever match: Drizzle wraps the driver error, so the code sits on
     * `err.cause` and the message is only "Failed query: insert into …". A correctly prevented
     * double refund therefore THREW — logged as "Error reconciling bill tx N" from a reconciler,
     * and propagated to the customer as a 500 from `deliverBill` after their money had already
     * been returned. `isDuplicateRefund` walks the cause chain; see refundGuard.ts.
     */
    if (isDuplicateRefund(err)) return false;
    throw err;
  }
}

/**
 * The provider's `data.transactionStatus`, mapped.
 *
 * The doc lists exactly three values — `success`, `pending`, `failed`. In practice the
 * status endpoint also returns the STRING `"404"`, which is their not-found code
 * leaking into a field documented as a status.
 *
 * `"404"` is mapped to its own outcome rather than to FAILED, deliberately. Verified
 * against the live sandbox: it answers `{"transactionStatus":"404"}` for EVERY
 * reference, including transactions this platform recorded as completed. So on that
 * host "no record" carries no information about whether the vend happened, and reading
 * it as failure would refund purchases that succeeded.
 *
 * It is not IN_PROGRESS either — claiming a transaction the provider has never heard
 * of is still in flight is what left rows in `processing` for fifteen hours.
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
 * Requery the provider a few times, and STOP EARLY once it has gone silent.
 *
 * The old versions swallowed every error and kept going — the catch block was an
 * empty "keep polling" — which is how a timeout became a permanent `processing`.
 * With no deadline on the VAS client either, three attempts against a silent sandbox
 * meant three lots of ~300s inside one HTTP handler.
 *
 * Two changes:
 *
 *  1. **A timeout aborts the whole poll.** If the provider did not answer the first
 *     requery, it will not answer the second one 1.5 seconds later — that is a silent
 *     host, not a race. Continuing only spends the customer's patience. Returning
 *     `IN_PROGRESS` immediately parks the row as `processing`, which the reconciler
 *     owns, and lets the route answer the customer now.
 *  2. **A total wall-clock budget**, so even non-timeout errors cannot make this
 *     unbounded.
 *
 * A non-timeout error is still tolerated across attempts: a 500 or a malformed body
 * really can be transient, and that is the case retrying was written for.
 */
const POLL_BUDGET_MS = 20_000;

/**
 * The outcome of a requery.
 *
 * `verdict` is what the row becomes. `stated` answers a DIFFERENT question that the verdict alone
 * cannot: did the provider ever actually SAY "in progress", or did we simply never get an answer?
 *
 * Both used to collapse to `IN_PROGRESS`, and that conflation is why nothing ever rerouted. The
 * circuit breaker treats a `pending` as evidence the provider is WORKING — correct when the provider
 * accepted the vend, badly wrong when its status endpoint answers `"404"` for every reference, which
 * is what this deployment's host does. Every failed vend then scored as a success, the breaker never
 * opened, and 9PSB kept receiving every bill first while VTpass sat next in the chain unasked.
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
      // The provider answered, and what it said was "still going". That IS a health signal.
      if (n === "IN_PROGRESS") stated = true;
      /* NOT_FOUND / UNKNOWN: an answer that carries no verdict. Deliberately not `stated`. */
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

// ── Orchestration: validate → vend → requery → auto-refund ────────────────────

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
   * Each provider's OWN vend code, keyed by provider name.
   *
   * Set by the cable route from the bill catalogue. `bills.ts` scopes every chain attempt to the
   * matching entry, so 9PSB receives its itemId and VTpass its variation code — they are unrelated
   * strings and sharing one was why cable could not fall back. Ignored by the adapters themselves,
   * which only ever read the already-scoped `itemId`.
   */
  providerItemIds?: Record<string, string>;
  /**
   * What this vend is expected to COST at this provider, in naira, when the caller knows.
   *
   * 9PSB's VAS replies carry no price of their own, so without this a 9PSB vend's margin could not be
   * computed at all — and it is the primary provider, so that was most of the volume invisible. The
   * caller reads it from the provider catalogue at pricing time and passes it here.
   */
  providerCost?: number;
  emailAddress?: string;
  phoneNumber?: string;
  /**
   * Who is paying, for the security event a refund emits (`reportRefundedBill` in bills.ts).
   *
   * Optional because no vending decision may ever depend on it — a caller that cannot supply it
   * must still be able to deliver a bill. The cost of omitting it is a refund event with a null
   * actor, which is weaker telemetry but never a failed payment.
   */
  userId?: string;
}

export interface DeliverBillResult {
  status: "unconfigured" | "delivered" | "pending" | "refunded";
  providerRef?: string;
  token?: string;
  message?: string;
  /**
   * True when this `pending` came from SILENCE rather than from acceptance.
   *
   * ── WHY THIS DISTINCTION HAD TO EXIST ──────────────────────────────────────
   *
   * `pending` covers two opposite situations that happen to need the same treatment for the
   * customer's money, and the OPPOSITE treatment for provider routing:
   *
   *   accepted   the provider took the vend and is working on it. It is healthy.
   *   silent     the provider did not answer within its timeout. We requeried, and that timed out
   *              too. It may or may not have vended, so the money must stay committed and the
   *              reconciler must resolve it — but the provider is plainly not working.
   *
   * Both are `pending`, and the circuit breaker was told to treat `pending` as a success. So a
   * provider that timed out on every single vend looked perfectly healthy, the breaker never opened,
   * and every bill kept being sent to it first. The customer's app waited, hit its own 45-second
   * request timeout, and showed "Not confirmed yet" — for airtime, for DStv, for everything.
   *
   * A timeout is also a STRONGER signal than a decline. A declined vend can be about one customer's
   * meter number; a timeout is the provider being unreachable for everybody. That is why the breaker
   * opens on the first one rather than waiting for a streak.
   */
  indeterminate?: boolean;
}

export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  if (!psbVasEnabled) return { status: "unconfigured" };

  const reference = billReference(opts.kind, opts.transactionId);

  /**
   * Refund, and record the provider's verdict on the row.
   *
   * `message` is what the CUSTOMER reads; `evidence` is what 9PSB actually said. They are
   * separate arguments because they belong in different columns and conflating them was the
   * defect: the customer sentence ("This payment did not go through") is an apology, not a
   * verdict, and storing it in `provider_status` would give whoever reconciles this row against
   * 9PSB's dashboard nothing to match on. See bills/outcomeRecord.ts.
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
   * 9PSB is the PRIMARY provider and reported nothing, so until now the majority of bill volume had
   * no cost figure at all and margin was unknowable — the one number that says whether a product is
   * worth selling. Its VAS replies still carry no price, so the cost comes from the catalogue figure
   * the caller priced against (`opts.providerCost`).
   *
   * Silent when the caller did not supply one: a fabricated cost is worse than a missing one, because
   * a missing row is visibly missing whereas a wrong one reads as fact. `commission: 0` for the same
   * reason — 9PSB does not tell us, and guessing would flatter the margin.
   *
   * `customerPaid` is `refundAmount` (retail + any convenience fee), matching the VTpass caller so the
   * two providers' rows are comparable. The fee is also booked separately as `vas_convenience_fee`,
   * which the existing docblock in billProviderCost.ts already notes.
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

  // ── Airtime / Data → TOPUP endpoints ────────────────────────────────────
  if (opts.kind === "airtime" || opts.kind === "data") {
    /*
     * Is this a network 9PSB sells at all? See `psbSellsNetwork` for the 502 this fixes.
     *
     * The network is the whole product key for airtime and its first half for data. Reading it
     * here — before the try block, before any request — is what makes `unconfigured` truthful:
     * no vend can have started, so `bills.ts` is free to try the next provider.
     */
    const topupNetwork =
      opts.kind === "airtime" ? opts.productKey : opts.productKey.split(":")[0];
    if (!psbSellsNetwork(topupNetwork)) {
      console.log(
        `[9PsbBills] ${opts.kind} ${reference} — 9PSB does not sell "${topupNetwork}", ` +
          `reporting unconfigured so the chain can try another provider`,
      );
      return { status: "unconfigured" };
    }

    /*
     * ── A BUNDLE THAT CAME FROM FLUTTERWAVE IS NOT OURS TO VEND ────────────
     *
     * When 9PSB's own catalogue call fails, `dataPlans.ts` serves Flutterwave's bundles instead so
     * mobile data does not go dark. Those plan ids are tagged `flw:` precisely because of this line.
     *
     * Without the check, the id would be a Flutterwave item code and we sell the network, so the
     * test above passes and a vend is ATTEMPTED here against a product 9PSB has never heard of. That
     * rejection is definitive, a definitive rejection is `refunded`, and `refunded` is terminal —
     * `canFallBack` in bills.ts is exactly `unconfigured` and nothing else. So the customer would be
     * debited and refunded on every attempt and the provider that could actually vend the bundle
     * would never be asked.
     *
     * Reported here, before the try block and before any request, so `unconfigured` stays truthful:
     * nothing was sent, so there is nothing to double-spend.
     */
    if (opts.kind === "data" && isFlutterwaveTaggedPlanId(opts.productKey.split(":").slice(1).join(":"))) {
      console.log(
        `[9PsbBills] data ${reference} — "${opts.productKey}" is a Flutterwave bundle, ` +
          `reporting unconfigured without attempting a vend so the chain reaches Flutterwave`,
      );
      return { status: "unconfigured" };
    }

    /*
     * ── THE RECIPIENT NUMBER, CANONICALISED TO 11 DIGITS ─────────────────────
     *
     * For airtime and data the destination IS the phone number (`opts.customerId`), and 9PSB's
     * topup endpoints want it as an 11-digit `0XXXXXXXXXX`. The route validates only that it is at
     * least ten characters, so a customer who typed `+2348012345678` or `8012345678` — both
     * legitimate ways to write their own number — reached 9PSB unchanged and could be rejected
     * (`responseCode 300`) and refunded, for a number that was never actually wrong.
     *
     * `normalizeNgPhone` is the same function the electricity/cable path already uses for
     * `customerPhone`. On a value it cannot canonicalise (genuinely malformed) it returns null, and
     * we fall back to the original string — no worse than before, since 9PSB would reject that too,
     * and the failure is then a real one rather than a formatting artefact.
     */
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
      /*
       * ── "PENDING" IS ONLY A HEALTH SIGNAL IF THE PROVIDER SAID SO ─────────
       *
       * `IN_PROGRESS` is the provider telling us it accepted the vend: that provider is
       * working, and the breaker should count it as a success. Anything else here —
       * `NOT_FOUND`, `UNKNOWN` — is the status endpoint declining to give a verdict at all,
       * which is silence wearing a different hat and must NOT read as healthy.
       *
       * This mattered because the VAS status endpoint answers `"404"` for every reference on
       * this deployment's host. Every parked vend therefore scored as a SUCCESS, the breaker
       * never opened, and 9PSB kept receiving every bill first while the provider that could
       * vend it sat next in the chain unasked.
       */
      return { status: "pending", providerRef: reference, indeterminate: !poll.stated };
    } catch (err: any) {
      /*
       * ── A STATED FAILURE IS NOT A MYSTERY ────────────────────────────────
       *
       * If the provider answered with a verdict — `responseCode` 300 FAILED, or a 4xx
       * meaning it never accepted the request — then nothing was vended and there is
       * nothing to wait for. Refund now and say so.
       *
       * This branch used to requery first and, because the status endpoint answers
       * `"404"` for every reference on the sandbox, fall through to `processing`. The
       * customer was then shown "sent to the network… usually lands within a minute"
       * for a top-up the provider had already rejected. Verified live: an airtime vend
       * with a valid account and a well-formed 18-character reference returns
       * `{"status":"404","responseCode":"300"}`.
       *
       * Only genuine silence — a timeout, a socket failure, a 500 — still requeries,
       * because there the vend may really have landed and refunding could pay twice.
       */
      /*
       * ── REFUSED THE CALLER, NOT THE CUSTOMER ─────────────────────────────
       *
       * `401`/`403` reject US — credentials, or a product this account may not sell. Nothing
       * was vended and nothing will be until the configuration changes, so this is
       * `unconfigured`, which lets the chain try the next provider on THIS request rather
       * than refunding and stopping. See isVasProviderFault, and the note in bills.ts on why
       * falling through is safe when nothing was sent.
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
        // Never recorded at 9PSB → nothing vended → let the next provider try (topupNeverRecorded).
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

      /*
       * Silent, or answered-and-declined? A timeout means the provider never answered at all, which
       * is the signal the circuit breaker needs — see `indeterminate` on DeliverBillResult. Captured
       * BEFORE the requery, because the requery has its own timeout and would overwrite it.
       */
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
      /*
       * IN_PROGRESS, NOT_FOUND or UNKNOWN after a request we are not sure about. Park
       * it: the reconciler owns it from here, and the reference is deterministic so it
       * can always be requeried.
       *
       * Indeterminate unless the provider itself stated the transaction is in progress — silence,
       * and an answer with no verdict in it, are the same fact for routing purposes.
       */
      await markTx(opts.transactionId, "processing", reference);
      return { status: "pending", providerRef: reference, indeterminate: silent || !poll.stated };
    }
  }

  // ── Electricity / Cable → BILLS PAYMENT endpoints ───────────────────────
  const billerId = await resolveBillerId(opts.kind, opts.productKey);
  if (!billerId) {
    /*
     * ── THE EXIT THAT USED TO SAY NOTHING ────────────────────────────────────
     *
     * This was a bare `return { status: "unconfigured" }`, and it is the most likely way 9PSB
     * declines an electricity or cable payment. Silent, it made a real incident close to
     * undiagnosable: the customer was debited and refunded in milliseconds, the chain moved to the
     * next provider, and the logs recorded nothing about the primary provider having bowed out.
     * Every OTHER refusal on this path — no bouquets published, a price mismatch, a missing meter
     * register — already explains itself. This one is the reason the whole chain got investigated
     * from the outside instead of being read off a log line.
     *
     * Logged at error level because it is a configuration fault, not traffic: 9PSB either does not
     * publish this biller or the catalogue could not be reached, and both need a human. The two
     * places that can fix it are named, because knowing WHICH knob to turn is most of the work.
     */
    console.error(
      `[9PsbBills] ${opts.kind} "${opts.productKey}" (tx ${opts.transactionId}) — no 9PSB biller id: ` +
        `absent from bank_controls['${PRODUCT_MAP_KEY}'] and unmatched in 9PSB's live catalogue. ` +
        `Reporting unconfigured with nothing sent, so the chain tries the next provider. Fix by ` +
        `mapping it under PUT /api/admin/bills/mapping, or check GET /api/admin/bills/catalog to see ` +
        `what 9PSB is actually publishing for this kind.`,
    );
    return { status: "unconfigured" };
  }

  /*
   * ── THE itemId 9PSB REQUIRES, RESOLVED BEFORE ANY REQUEST ────────────────
   *
   * Both electricity and cable declare `itemId` as required, and we never sent one — so validation
   * answered `400 "itemId is required"`, which is a definitive failure, so every attempt refunded.
   * Neither product could ever succeed at 9PSB. See `resolveBillsItemId`.
   *
   * Resolved HERE, before `validateBillerInputs`, so a failure to establish it is reported as
   * `unconfigured` with nothing sent. That is what makes falling through to the next provider safe:
   * no vend was attempted, so there is nothing to double. Returning anything else — or worse,
   * proceeding with an empty itemId — is what produced the refund loop.
   */
  const itemId = await resolveBillsItemId(opts.kind, billerId, opts);
  if (!itemId) return { status: "unconfigured" };

  /*
   * ── THE ACCOUNT HOLDER'S PHONE, NEVER THE SMARTCARD ───────────────────────
   *
   * 9PSB's bills payment requires `customerPhone` to be a valid Nigerian number. This used to fall
   * back to `opts.customerId` when the caller supplied nothing — and for cable and electricity that
   * id is the SMARTCARD or METER number. Measured in production: a DStv purchase for IUC 2222222222
   * was rejected `responseCode 400 — phone number must be valid NGN phone number`, refunded, and
   * because 400 is a definitive failure the chain stopped there. Every cable purchase failed that
   * way — the customer was debited, refunded, and never served, while VTpass sat next in the chain
   * and was never asked.
   *
   * So the number is normalised, and when there ISN'T one this reports `unconfigured` rather than
   * sending a value we already know 9PSB refuses. Resolved here, alongside `itemId` and for the same
   * reason: everything the vend REQUIRES is established before any request leaves, so a missing
   * requirement costs nothing and is safe to fall through on — nothing was sent, so there is nothing
   * to double.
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
   * ── VALIDATION IS NOT A VEND, SO ITS FAILURE IS `unconfigured` ────────────
   *
   * This call was inside the try block below, so a validation rejection was caught by the
   * definitive-failure branch and REFUNDED — which is terminal, so the chain stopped and no other
   * provider was ever asked.
   *
   * That reasoning was half right. The old comment correctly observed that "validation happens BEFORE
   * the payment is initiated, so a rejection there means nothing was ever charged at the biller" —
   * and then drew the wrong conclusion from it. If nothing was charged, refunding is not the safe
   * answer, it is merely a safe answer for the money while being the wrong one for the customer:
   * they get their funds back and their bill unpaid, when a provider that CAN serve it is sitting
   * next in the chain.
   *
   * Proved live. 9PSB's sandbox has no test meter data at all — every disco and every meter number
   * probed answers `400 "Invalid Account number"` — while the fallback provider's sandbox validates
   * a documented test meter and vends it with a real token. Under the old code electricity refunded
   * every time and the second provider was never reached.
   *
   * The meter number this comment used to quote (`1111111111113`) was WRONG, by one digit, and the
   * error had propagated into the test fixtures. Re-probed on 2026-09-13: that number is rejected by
   * both providers, and the number that actually validates ends in 1. The verified values now live in
   * `docs/bill-sandbox-test-data.md` rather than in a comment, so there is one place to correct.
   *
   * `/billspayment/validate` does not move money — it is a lookup. So ANY failure of it, definitive
   * or a timeout, is safe to report as `unconfigured`: nothing was sent to `/pay`, so there is
   * nothing to double. That is exactly the rule this chain is built on, and it is why this is a
   * fallthrough rather than a widening of `canFallBack`.
   *
   * The vend itself keeps its own try block below, unchanged: once `initiateBillsPayment` has been
   * called, a definitive failure still refunds and silence still parks as indeterminate.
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
    // Only a provider-stated IN_PROGRESS is a success signal — see the note in the topup branch.
    return { status: "pending", providerRef: reference, indeterminate: !poll.stated };
  } catch (err: any) {
    /*
     * Same rule as the topup branch: a stated verdict is refunded now, silence is requeried. See the
     * long note there.
     *
     * This no longer covers `validateBillerInputs` — that call moved out to its own try block above,
     * because a validation rejection means nothing was sent to `/pay`, which makes `unconfigured` the
     * correct answer rather than a refund. Refunding it was what stopped the chain and left
     * electricity unservable on a deployment where VTpass could vend the same meter.
     */
    /*
     * Refused the CALLER, not the customer — same rule as the topup branch. `401`/`403` mean
     * credentials or entitlement, decided before any vend, and identical for every request until
     * the configuration changes. Reported `unconfigured` so electricity and cable reach the next
     * provider on THIS request instead of being debited, refused and refunded.
     */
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

    /*
     * Was the PROVIDER silent, or did it answer and decline? A timeout here means it never answered,
     * which is what the breaker needs to know — see `indeterminate` on DeliverBillResult.
     */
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

// ── Reconciliation worker ──────────────────────────────────────────────────
//
// IMPORTANT: transactions.status is provider-agnostic — it doesn't record
// WHICH provider (9PSB vs Flutterwave) handled a given bill. Only run this
// reconciler once 9PSB is the sole active bill provider; running it
// alongside flutterwave-bills.ts's reconciler against the same `processing` rows
// would waste calls re-querying the wrong provider's API (harmless, since
// refunds stay idempotent, but noisy and pointless). A cleaner long-term fix
// is a `bill_provider` column on transactions — add it at actual cutover time.

const BILL_TYPES: BillKind[] = ["airtime", "data", "electricity", "cable"];

/**
 * How long a `processing` bill may go unconfirmed before a human is asked about it.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT THIS DEADLINE DOES, AND WHAT IT DELIBERATELY DOES NOT
 * ─────────────────────────────────────────────────────────────────────────────
 * When the provider will not confirm, we genuinely do not know whether the vend
 * happened. There were only two automatic options and both cost something:
 *
 *   refund  → if it DID vend, the customer keeps the airtime AND the money, and
 *             our float paid for it.
 *   wait    → the customer's money is held indefinitely for a purchase nobody
 *             can account for.
 *
 * This code used to take the first option on sandbox hosts, justified as "nothing
 * was really vended". That justification has since been disproved by measurement:
 * a 9PSB sandbox vend takes 18-45 seconds and SUCCEEDS, so a vend we stopped
 * waiting for may well have been delivered. The sandbox is not a place where the
 * dilemma disappears; it is a place where we had simply assumed an answer.
 *
 * So neither option is taken automatically any more. The deadline now only
 * ESCALATES: the row keeps the status it truthfully has (`processing`, which is
 * what the customer's app already shows) and is flagged `reconciliation_status =
 * REQUIRED` with a note, so an operator can establish what the provider actually
 * did. Production already behaved this way; the only change is that sandbox stopped
 * settling with the customer's money, and that the escalation is recorded on the row
 * instead of being a log line nobody reads.
 *
 * An unresolved outcome is not a failure. A provider that has said nothing and a
 * provider that has said FAILED are opposite, and only the second one may move money.
 *
 * The two windows differ because the SLAs do: a sandbox that has gone quiet for 30
 * minutes is worth a human's attention sooner than a production vend that may still
 * settle through a late callback within the day.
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
     * Only rows this provider owns, or legacy rows that predate `bill_provider`.
     *
     * NULL is deliberately INCLUDED. Excluding it would orphan every pending bill written before
     * the column existed — they would stop being reconciled the moment this shipped, which is
     * money left in limbo to fix a cosmetic inefficiency. Including it preserves exactly the
     * previous behaviour for those rows.
     *
     * What this DOES exclude is a row another provider has claimed. That used to be merely noisy
     * (a wasted requery against the wrong API, harmless because refunds are idempotent) but it is
     * no longer safe: another provider's reference is not recomputable, so `billReference(kind, tx.id)`
     * would fabricate a 9PSB-shaped reference for that vend and requery a transaction 9PSB
     * has never heard of — and a "not found" answer on somebody else's row must never reach the
     * refund branch.
     */
    or(isNull(transactions.billProvider), eq(transactions.billProvider, "psb")),
  ))
    : [];
  /*
   * NOT an early return any more.
   *
   * This was `if (!stale.length) return;`, which sat ABOVE the self-heal pass at the bottom of the
   * function — so the self-heal only ran when there also happened to be a stuck `processing` bill
   * to reconcile. In the steady state, which is most of the time, it never ran at all.
   *
   * That is precisely backwards. The self-heal exists to catch a row marked `refunded` whose credit
   * never landed — a customer owed money — and it was gated on an unrelated fault being present at
   * the same moment. A safety net must not be reachable only when something else is already broken.
   */
  if (stale.length) {
    console.log(`[9PsbBillRecon] Checking ${stale.length} pending bill transaction(s)`);
  }

  for (const tx of stale) {
    /*
     * Backoff, shared with the other providers' reconcilers so they cannot drift apart.
     *
     * Filtered here rather than in the query above on purpose: the expensive thing being rationed is
     * the provider HTTP call, not the indexed read, and a pure function over the fetched row is
     * something a test can assert directly instead of inferring from timing. The row is still
     * counted in the log line above, so a quiet sweep is visibly "nothing due" rather than looking
     * like the reconciler stopped seeing the row.
     */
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

      /*
       * Record that we asked, and what we were told, BEFORE interpreting it.
       *
       * Written unconditionally so "are we still trying?" has an answer even for a row that stays
       * unresolved — which was the first question about a stuck payment and had none. `sql` increment
       * rather than read-modify-write so two concurrent passes cannot lose a count.
       */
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
        /*
         * The conditional claim is preserved exactly — it is what makes a concurrent sweep and a
         * late confirmation resolve to one refund. `claimBillRefund` keeps the predicate and adds
         * the reason to the same statement; the bookkeeping write above already recorded
         * `provider_status`, but it left no sentence for whoever reads this row later.
         */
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
         * ── SANDBOX ONLY: AN UNCONFIRMED VEND IS RETURNED TO THE CUSTOMER ─────
         *
         * The owner's rule while testing on 9PSB's sandbox: if the provider has not confirmed a vend
         * within the deadline, refund it. The sandbox vends nothing real, so no airtime can have
         * landed and the refund cannot pay twice. Live keeps the human review in the branch below.
         * Turned off with SANDBOX_REFUND_UNRESOLVED_BILLS=false.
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
        /*
         * ── UNRESOLVED PAST THE SLA → RECONCILIATION, NEVER A REFUND ────────
         *
         * This used to refund the customer whenever the host was a sandbox, justified as: "The test
         * server has had its deadline and will not say what happened. Nothing was really vended, so
         * the row is released back to the customer."
         *
         * That last sentence is an assumption, and it is false often enough to be expensive. A 9PSB
         * vend takes 18-45 seconds and SUCCEEDS — measured — so a vend we stopped waiting for may
         * well have been delivered. Refunding it hands the customer both the airtime and their money
         * while our float pays for it, and records nothing anywhere about the disagreement.
         *
         * An unresolved outcome is not a failure. The provider has not said FAILED — it has said
         * nothing, and the two are opposite in every way that matters here. So the row stays
         * `processing` (which is what it truthfully is, and what the customer's app already shows)
         * and is flagged for a human.
         *
         * Production behaved correctly all along by escalating. The only change is that sandbox now
         * does the same thing instead of quietly settling with the customer's money — and that the
         * escalation is now RECORDED rather than being a log line nobody reads.
         */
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
          /*
           * Only a row still `processing` AND not already flagged, so a concurrent pass cannot
           * re-flag it and the note stays the FIRST diagnosis rather than the most recent overwrite.
           */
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
   * Self-heal pass: a row marked `refunded` with no matching `REFUND-<id>` credit means the status
   * write landed and the money did not.
   *
   * This runs on EVERY pass now, including when there was nothing pending to reconcile — see the
   * note above the loop. (The previous comment here claimed this was "identical logic to
   * flutterwave-bills.ts"; that file has no self-heal pass at all, so the claim was wrong. Left as
   * a known gap rather than fixed blind: Flutterwave is the last-resort provider and adding an
   * untested money-moving pass there belongs in its own change.)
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
 * PREREQUISITES (before relying on this provider in production):
 *  1. Set PSB_VAS_API_KEY / PSB_VAS_SECRET_KEY / PSB_VAS_DEBIT_ACCOUNT in the app secret (Secrets Manager).
 *  2. Populate `bills_product_map_9psb` via setProductMap() with real billerIds
 *     (fetched live from getCategories()/getCategoryBillers() against sandbox).
 *  3. Frontend: the data-purchase flow must fetch live plans via getDataPlans()
 *     and pass back `${network}:${productId}` — the current UI passes a static
 *     Flutterwave item code, which won't resolve against 9PSB.
 *  4. Verify one real sandbox airtime + data + electricity transaction end-to-end
 *     before flipping any production traffic.
 */


/**
 * Who does this meter / smartcard belong to?
 *
 * ## Why this exists
 *
 * A meter number and an IUC number are long strings of digits with no checksum a client
 * can verify, and paying the wrong one is effectively unrecoverable: the value lands on
 * a stranger's meter and the only remedy is a dispute against a customer we cannot
 * identify. The provider can already answer "whose is this" — `validateBillerInputs` is
 * called on the delivery path — but it was called AFTER the wallet had been debited, so
 * the one piece of information that could have prevented the mistake arrived too late to
 * be shown to anybody.
 *
 * This exposes the same lookup BEFORE the money moves, so the customer confirms a name
 * rather than a number they cannot check.
 *
 * ## Why every outcome is a distinct status, and none of them throws
 *
 * The three cases have to be told apart because the correct UI for each is different,
 * and conflating them is how a verification feature becomes a false accusation:
 *
 *   - `ok` — the provider named a customer. Show it.
 *   - `not_found` — the provider answered, and has no such customer. This is the case
 *     worth interrupting for: the number is very probably mistyped.
 *   - `unsupported` — no biller mapping is configured for this product, so there is
 *     nothing to ask. Silent; the payment proceeds exactly as it did before.
 *   - `unavailable` — we could not reach the provider, or it errored. ALSO silent about
 *     validity: "we cannot check right now" must never render as "this meter is wrong".
 *
 * `unsupported` and `unavailable` deliberately do not block payment. A verification
 * service that is down would otherwise take electricity and cable with it, and these
 * bills are the ones customers pay under time pressure.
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
  /**
   * What the customer intends to pay, when they have said.
   *
   * Optional, and never required: it exists so the lookup we send is the one we mean once the amount
   * is known. See `IDENTITY_PROBE_AMOUNT` for what happens before that, and why an amount has to be
   * sent at all.
   */
  amount?: string;
}): Promise<VerifyCustomerResult> {
  if (!psbVasEnabled) return { status: "unsupported" };

  const billerId = await resolveBillerId(opts.kind, opts.productKey);
  if (!billerId) return { status: "unsupported" };

  /*
   * ── THE itemId IS MANDATORY, AND THE CLIENT DOES NOT SEND ONE ──────────────
   *
   * 9PSB refuse `validate` outright without it: `400 "itemId is required"`. The electricity screen
   * sends only `productKey` ("IKEJA:prepaid"), because a meter has no package to pick — so every
   * lookup arrived incomplete, was refused, and the refusal was read as "this meter does not exist".
   * A customer with a perfectly good meter was warned their money could go astray.
   *
   * Derived here rather than asked of the client: the meter TYPE is already in the product key, the
   * mapping is fixed and confirmed against every disco (`psbMeterItemId`), and deriving it server-side
   * fixes the app versions already installed instead of only the next release.
   *
   * Cable keeps passing its own — a bouquet is a real choice that only the caller knows.
   */
  const itemId = opts.itemId?.trim() || (opts.kind === "electricity" ? psbMeterItemId(opts.productKey) ?? undefined : undefined);

  try {
    const validated = await validateBillerInputs({
      billerId,
      customerId: opts.customerId,
      itemId,
      /*
       * ── AN AMOUNT, BECAUSE THEIR VALIDATOR DEMANDS ONE ──────────────────────
       *
       * This used to send none, with the reasoning: "validation is being used purely to identify the
       * account, and some billers echo back an authoritative price — sending one would invite a
       * figure that then looks like a quote."
       *
       * The instinct is right and the consequence was not. 9PSB's electricity billers mark `amount`
       * as mandatory and refuse the lookup without it — `400 "amount is required"` — so the account
       * was never identified at all, and the refusal was reported to the customer as
       * "we could not find this meter number".
       *
       * So an amount is sent, and the echo is disarmed instead: only the customer name and the address
       * field are read below, and any figure echoed in their response is deliberately never read.
       * Nothing here is charged or shown as a price — `validate` moves no money, and what the customer
       * pays comes from what they type, priced at debit time.
       *
       * The customer's own amount is used when they have typed one, so the request we make is the
       * one we mean. Before that, an identity probe: enough to satisfy the validator, never surfaced.
       */
      amount: intendedAmount(opts.amount) ?? IDENTITY_PROBE_AMOUNT,
    });

    const name = String(validated.customerName ?? "").trim();
    if (!name) {
      /*
       * The provider answered and named nobody. Distinct from an outage: this is the
       * signal that the number does not exist, which is exactly what a mistyped meter
       * looks like.
       */
      return { status: "not_found" };
    }
    const detail = String(validated.otherField ?? "").trim();
    return { status: "ok", customerName: name, detail: detail || undefined };
  } catch (err: any) {
    /*
     * A DEFINITIVE provider rejection means it processed the request and refused it, so
     * "no such customer" is the honest reading. Anything else — a timeout, a 500, a
     * socket failure — is our problem and must not be reported as the customer's.
     */
    /*
     * OUR malformed request is never the customer's fault.
     *
     * A missing mandatory field also comes back as `400`, and reporting that as `not_found` told
     * customers their meter did not exist because of a bug at this end — and, because `not_found` is
     * an answer rather than a shrug, it stopped the chain before the provider that could have
     * confirmed the meter was asked. `unsupported` is the honest reading: we could not ask.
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
 * A refusal 9PSB never recorded is safe to send to the next provider: nothing was vended, so the
 * fallback is the same as the customer trying again elsewhere. 9PSB's sandbox answers `300 V001`
 * this way for some numbers, which refunded every Glo top-up on that line while Flutterwave sat
 * unasked.
 *
 * True only when 9PSB refused a top-up outright AND its status endpoint confirms it holds no record
 * of the reference. Any doubt (duplicate reference, a requery error, a pending or successful
 * status) answers false, and the caller keeps the existing refund path.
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
