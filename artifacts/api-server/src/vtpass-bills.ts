/**
 * VTpass bills orchestrator — airtime and data only.
 * ─────────────────────────────────────────────────────────────────────────────
 * Role: FALLBACK bill provider, behind 9PSB VAS and ahead of Flutterwave (see
 * `DEFAULTS.bills` in ProviderCapabilities.ts).
 *
 * Implements the same money-safety contract as psb-bills.ts and flutterwave-bills.ts so it is a
 * drop-in behind the same `deliverBill()` call site:
 *   - The caller ALWAYS debits the wallet first, then calls deliverBill().
 *   - On a CONFIRMED provider failure, refund the wallet and mark the debit `refunded`.
 *   - On an UNCERTAIN outcome, NEVER refund — mark `processing` and let the reconciler finish.
 *     Never both deliver AND refund.
 *   - Refund credits reuse the deterministic `REFUND-<txId>` reference, so they stay exactly-once
 *     no matter which provider handled the vend.
 *
 * ══ WHERE THIS PROVIDER IS GENUINELY DIFFERENT ══════════════════════════════
 *
 * The other two mint their reference as a pure function of `(kind, transactionId)`, so any code
 * at any later time can recompute it. VTpass forbids that: `request_id` must begin with today's
 * date in Africa/Lagos, and code `085` rejects a stale one. Two consequences drive this file's
 * whole shape.
 *
 * ── 1. THE REFERENCE IS WRITTEN BEFORE THE CALL, NOT AFTER ───────────────────
 *
 * psb-bills stamps its reference onto the ledger row only once it knows the outcome
 * (`markTx(txId, "processing", reference)`). It can afford to: if the process dies mid-vend, the
 * reconciler recomputes the same reference from the row and requeries.
 *
 * Do that here and a crash between `pay()` and the stamp loses the request id forever. The
 * customer is debited, VTpass may well have vended, and there is no string left with which to
 * ask. So the reference is claimed FIRST, in its own committed write, and only then is the HTTP
 * call made. A crash after the claim leaves a requeryable row; a crash before it leaves a row no
 * provider ever touched.
 *
 * ── 2. THE CLAIM IS ALSO THE DUPLICATE-PURCHASE GUARD ────────────────────────
 *
 * The claim is conditional on `bill_provider IS NULL`, so exactly one attempt can ever own a
 * transaction. If a second `deliverBill` arrives for the same row — a retry that slipped past the
 * idempotency window, a concurrent worker — the claim fails, and this module REQUERIES the
 * reference already stored instead of paying again. That matters more here than anywhere else in
 * the pipeline: VTpass deduplicates on `request_id`, so paying again under a freshly minted id is
 * not a retry, it is a second purchase.
 *
 * The mirror of that is `releaseClaim`: when VTpass rejects the request outright (bad credentials,
 * empty prepaid wallet, product not whitelisted) nothing was vended, so the claim is undone and
 * the row is handed back to the chain clean. Without that, a rejected VTpass attempt would leave a
 * reference the reconciler requeried forever against a request VTpass had never accepted.
 *
 * ── SCOPE: AIRTIME AND DATA ONLY, DELIBERATELY ───────────────────────────────
 *
 * VTpass also sells electricity, cable, education and insurance. This module answers
 * `unconfigured` for anything but airtime and data, so the chain falls straight through to
 * Flutterwave. Cable and electricity are excluded because `billerCatalogue.ts` and
 * `verifyBillerCustomer` call 9PSB directly rather than through the provider chain — a
 * VTpass-served cable purchase would still be PRICED from 9PSB's catalogue. Education and
 * insurance have no `BillKind` and are outside PulsePay's product scope.
 */

import { db } from "./db.js";
import { bankControls, transactions } from "@workspace/db";
import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { storage } from "./storage.js";
import { recordProviderCost } from "./billProviderCost.js";
import { isDuplicateRefund } from "./refundGuard.js";
import {
  costOf,
  isVtpassRequestId,
  isVtpassTimeout,
  pay,
  requery,
  vtpassCodeOf,
  vtpassConfigured,
  vtpassRequestId,
  vtpassSandboxMode,
  type VtpassBillKind,
  type VtpassReply,
} from "./vtpass.js";

/** The value written to `transactions.bill_provider`. Must match the `ProviderName`. */
export const VTPASS_PROVIDER = "vtpass";

const PRODUCT_MAP_KEY = "bills_product_map_vtpass";

export type BillKind = "airtime" | "data" | "electricity" | "cable";

/** The two kinds this provider serves. Everything else falls through to the next provider. */
const SERVED_KINDS: readonly BillKind[] = ["airtime", "data"];

export interface DeliverBillOpts {
  kind: BillKind;
  transactionId: number;
  productKey: string;
  customerId: string;
  amount: number;
  walletId: number;
  refundAmount: number;
  refundNote: string;
  needsValidation: boolean;
  itemId?: string;
  emailAddress?: string;
  phoneNumber?: string;
}

export interface DeliverBillResult {
  status: "unconfigured" | "delivered" | "pending" | "refunded";
  providerRef?: string;
  token?: string;
  message?: string;
}

/** Uniform name consumed by the bills dispatcher. */
export const billProviderEnabled = () => vtpassConfigured();

// ── Product mapping (admin-configurable, stored in bank_controls) ─────────────

/**
 * Our product key → VTpass's identifiers.
 *
 *   airtime: `{ "mtn": "mtn" }`                        — network name → serviceID
 *   data:    `{ "mtn:1001": "mtn-data:mtn-10mb-100" }` — our `network:productId` →
 *                                                        `serviceID:variation_code`
 *
 * Data cannot have a default. PulsePay's data `productId` comes live from 9PSB's catalogue at
 * purchase time and has no relationship to a VTpass `variation_code`, so an unmapped plan must
 * report `unconfigured` and let the chain move on. Guessing a variation code would buy the
 * customer a bundle they did not choose.
 */
export type VtpassProductMap = {
  airtime?: Record<string, string>;
  data?: Record<string, string>;
};

/**
 * Airtime service IDs, which ARE safe to default.
 *
 * VTpass's four airtime service IDs are stable, publicly documented and unambiguous, and airtime
 * has no variations — the only decision is which network. Requiring an admin to map
 * `mtn → mtn` before the fallback works would mean the fallback silently does nothing on the day
 * it is first needed. The map still overrides these.
 */
const DEFAULT_AIRTIME_SERVICE_IDS: Readonly<Record<string, string>> = {
  mtn: "mtn",
  airtel: "airtel",
  glo: "glo",
  // VTpass still calls 9mobile by its former name.
  "9mobile": "etisalat",
  "9 mobile": "etisalat",
  etisalat: "etisalat",
};

const normaliseKey = (s: string) => s.trim().toLowerCase();

export async function getProductMap(): Promise<VtpassProductMap> {
  const [row] = await db
    .select({ value: bankControls.value })
    .from(bankControls)
    .where(eq(bankControls.key, PRODUCT_MAP_KEY));
  if (!row?.value) return {};
  try {
    return JSON.parse(row.value) as VtpassProductMap;
  } catch (err: any) {
    // Same policy as the other two maps: an unreadable map disables this provider rather than
    // being partially guessed at. `unconfigured` then lets the chain fall through cleanly.
    console.error(
      `[VtpassBillsConfig] CRITICAL: ${PRODUCT_MAP_KEY} is not valid JSON — VTpass bill delivery ` +
        `is DISABLED until fixed. ${err?.message}`,
    );
    return {};
  }
}

export async function setProductMap(map: VtpassProductMap): Promise<void> {
  const value = JSON.stringify(map ?? {});
  JSON.parse(value);
  await db
    .insert(bankControls)
    .values({ key: PRODUCT_MAP_KEY, value })
    .onConflictDoUpdate({ target: bankControls.key, set: { value, updatedAt: new Date() } });
}

export interface ResolvedProduct {
  serviceID: string;
  variationCode?: string;
}

/**
 * Turn PulsePay's product key into VTpass's identifiers, or null when we cannot.
 *
 * Pure apart from the map read, and exported so the mapping can be asserted without a network.
 */
export function resolveProduct(
  kind: VtpassBillKind,
  productKey: string,
  map: VtpassProductMap,
): ResolvedProduct | null {
  if (kind === "airtime") {
    const key = normaliseKey(productKey);
    const mapped = map.airtime?.[key] ?? map.airtime?.[productKey];
    const serviceID = (mapped ?? DEFAULT_AIRTIME_SERVICE_IDS[key])?.trim();
    return serviceID ? { serviceID } : null;
  }

  // Data: `${network}:${productId}` → `${serviceID}:${variation_code}`.
  const raw = map.data?.[productKey] ?? map.data?.[normaliseKey(productKey)];
  if (!raw || !String(raw).trim()) return null;
  const [serviceID, ...rest] = String(raw).trim().split(":");
  const variationCode = rest.join(":").trim();
  /*
   * Both halves are required. A map entry of just `"mtn-data"` would vend SOMETHING at MTN with
   * no plan specified, which is worse than not vending at all — so an incomplete entry is treated
   * as unmapped.
   */
  if (!serviceID?.trim() || !variationCode) {
    console.error(
      `[VtpassBills] data product "${productKey}" maps to "${raw}", which is not ` +
        `"serviceID:variation_code" — treating as unmapped.`,
    );
    return null;
  }
  return { serviceID: serviceID.trim(), variationCode };
}

// ── Ledger helpers ───────────────────────────────────────────────────────────

async function markTx(txId: number, status: string): Promise<void> {
  await db.update(transactions).set({ status }).where(eq(transactions.id, txId));
}

async function refundOnce(txId: number, walletId: number, amount: number, note: string): Promise<boolean> {
  const refundRef = `REFUND-${txId}`;
  try {
    await storage.creditWallet(walletId, amount, note, "bill_refund", { gatewayReference: refundRef });
    return true;
  } catch (err: any) {
    // The partial unique index `uniq_bill_refund_ref` rejecting a second credit means the refund
    // already happened. That is success, not failure — and it has to be classified by walking the
    // `cause` chain, because Drizzle wraps the driver error. See refundGuard.ts.
    if (isDuplicateRefund(err)) return false;
    throw err;
  }
}

/**
 * Claim this transaction for VTpass and persist the request id, in one conditional write.
 *
 * `WHERE bill_provider IS NULL` is what makes it a claim rather than an assignment: exactly one
 * attempt can ever own a row, so a duplicate `deliverBill` cannot mint a second request id and
 * buy the same thing twice.
 */
async function claimVend(
  txId: number,
  requestId: string,
): Promise<
  | { claimed: true }
  | { claimed: false; heldBy: string | null; existingRef: string | null }
> {
  const rows = await db
    .update(transactions)
    .set({ gatewayTransactionReference: requestId, billProvider: VTPASS_PROVIDER })
    .where(and(eq(transactions.id, txId), isNull(transactions.billProvider)))
    .returning({ id: transactions.id });
  if (rows.length) return { claimed: true };

  const [row] = await db
    .select({
      billProvider: transactions.billProvider,
      ref: transactions.gatewayTransactionReference,
    })
    .from(transactions)
    .where(eq(transactions.id, txId));
  return { claimed: false, heldBy: row?.billProvider ?? null, existingRef: row?.ref ?? null };
}

/**
 * Undo a claim for an attempt VTpass refused outright.
 *
 * Guarded on BOTH the provider and the exact reference, so a concurrent writer that has since
 * taken the row is never clobbered. Without this, a rejected attempt would leave a stored
 * reference the reconciler requeried for ever against a request that was never accepted — and
 * would block the fallback chain from handing the row to the next provider.
 */
async function releaseClaim(txId: number, requestId: string): Promise<void> {
  await db
    .update(transactions)
    .set({ gatewayTransactionReference: null, billProvider: null })
    .where(
      and(
        eq(transactions.id, txId),
        eq(transactions.billProvider, VTPASS_PROVIDER),
        eq(transactions.gatewayTransactionReference, requestId),
      ),
    );
}

/** Record what the vend really cost, when the provider told us. Never throws. */
async function captureCost(opts: DeliverBillOpts, reply: VtpassReply): Promise<void> {
  const cost = reply.cost ?? costOf(reply.envelope);
  if (!cost) return;
  await recordProviderCost({
    provider: VTPASS_PROVIDER,
    kind: opts.kind,
    transactionId: opts.transactionId,
    faceValue: cost.faceValue,
    commission: cost.commission,
    totalCharged: cost.totalCharged,
    /*
     * `refundAmount` IS what the customer was debited — a full refund is, by definition, what
     * they paid. The routes compute it as face value less our discount and pass it here for
     * exactly that purpose.
     */
    customerPaid: opts.refundAmount,
    rate: cost.rate,
  });
}

// ── Delivery ─────────────────────────────────────────────────────────────────

export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  if (!vtpassConfigured()) return { status: "unconfigured" };
  if (!SERVED_KINDS.includes(opts.kind)) {
    // Not a refusal — a statement that this provider does not serve the product, so the chain
    // may safely try the next one. See the scope note at the top of the file.
    return { status: "unconfigured" };
  }
  const kind = opts.kind as VtpassBillKind;

  const product = resolveProduct(kind, opts.productKey, await getProductMap());
  if (!product) {
    console.log(
      `[VtpassBills] ${kind}/${opts.productKey} is not mapped for VTpass (tx ${opts.transactionId}) ` +
        `— leaving it to the next provider.`,
    );
    return { status: "unconfigured" };
  }

  const doRefund = async (message: string): Promise<DeliverBillResult> => {
    await markTx(opts.transactionId, "refunded");
    await refundOnce(opts.transactionId, opts.walletId, opts.refundAmount, opts.refundNote);
    return { status: "refunded", message };
  };

  const requestId = vtpassRequestId(kind, opts.transactionId);

  // ── WRITE-AHEAD. Committed before any HTTP call. See the header. ───────────
  const claim = await claimVend(opts.transactionId, requestId);
  if (!claim.claimed) {
    if (claim.heldBy === VTPASS_PROVIDER && isVtpassRequestId(claim.existingRef)) {
      /*
       * A VTpass attempt for this transaction already exists. Its reference is the only one
       * VTpass will recognise, so ASK about it — never pay again. A fresh request id would be a
       * brand-new purchase as far as VTpass is concerned.
       */
      console.warn(
        `[VtpassBills] tx ${opts.transactionId} already has VTpass attempt ${claim.existingRef} ` +
          `— requerying instead of paying again.`,
      );
      return resolveExisting(opts, claim.existingRef!, doRefund);
    }
    /*
     * Held by a different provider. The chain should never reach us in that case, so this is
     * defensive — and the safe answer is to touch nothing: that provider's reconciler owns the
     * row. Reporting `pending` keeps the money where it is and refunds nothing.
     */
    console.error(
      `[VtpassBills] CRITICAL: tx ${opts.transactionId} is held by "${claim.heldBy}" ` +
        `(ref ${claim.existingRef ?? "none"}) — VTpass will not touch it.`,
    );
    return { status: "pending", providerRef: claim.existingRef ?? undefined };
  }

  let reply: VtpassReply;
  try {
    reply = await pay({
      requestId,
      serviceID: product.serviceID,
      phone: opts.customerId,
      // Data lands on `billersCode`; the variation code fixes the price.
      ...(kind === "data"
        ? { billersCode: opts.customerId, variationCode: product.variationCode }
        : { amount: opts.amount }),
    });
  } catch (err: any) {
    /*
     * Silence, not a verdict. A timeout or a socket failure says nothing about whether VTpass
     * accepted and vended, so this is the one case where refunding could pay twice and re-paying
     * could charge twice. Park it; the reconciler owns it, and the reference is already stored.
     */
    console.warn(
      `[VtpassBills] ${kind} ${requestId} unconfirmed ` +
        `(${isVtpassTimeout(err) ? "timeout" : String(err?.message ?? err)}) — parking as processing.`,
    );
    await markTx(opts.transactionId, "processing");
    return { status: "pending", providerRef: requestId };
  }

  switch (reply.verdict) {
    case "DELIVERED":
      await markTx(opts.transactionId, "completed");
      await captureCost(opts, reply);
      return { status: "delivered", providerRef: requestId };

    case "FAILED":
      console.warn(
        `[VtpassBills] ${kind} ${requestId} declined by VTpass (${reply.reason}) — refunding.`,
      );
      return doRefund(reply.reason.includes("code 013")
        ? "That amount is below the minimum for this product."
        : reply.reason.includes("code 017")
          ? "That amount is above the maximum for this product."
          : "The network could not complete this top-up.");

    case "NO_ATTEMPT":
      /*
       * VTpass rejected the request before vending. Give the row back so the chain can try the
       * next provider with a clean slate — and log the code, because most reasons in this class
       * are ours to fix (empty prepaid wallet, un-whitelisted product, wrong credentials).
       */
      await releaseClaim(opts.transactionId, requestId);
      console.error(
        `[VtpassBills] VTpass refused ${kind}/${opts.productKey} outright (${reply.reason}) ` +
          `— tx ${opts.transactionId} released to the next provider.` +
          (vtpassCodeOf(reply.envelope) === "018"
            ? " VTPASS WALLET IS EMPTY — top it up."
            : ""),
      );
      return { status: "unconfigured", message: reply.reason };

    case "INDETERMINATE":
    default:
      /*
       * 099, 014, 019, 089, `000` with a pending status, an unreadable body. Explicitly NOT a
       * failure: `014` and `019` are VTpass's own duplicate guards telling us a request was
       * already accepted, so refunding here is how a delivered top-up gets given back for free.
       */
      console.log(
        `[VtpassBills] ${kind} ${requestId} indeterminate (${reply.reason}) — processing, reconciler owns it.`,
      );
      await markTx(opts.transactionId, "processing");
      return { status: "pending", providerRef: requestId };
  }
}

/**
 * A VTpass attempt already exists for this row: requery it rather than pay again.
 *
 * Only a DELIVERED or FAILED answer is acted on. Anything else stays `processing`, because the
 * one thing worse than a slow resolution here is a second purchase.
 */
async function resolveExisting(
  opts: DeliverBillOpts,
  existingRef: string,
  doRefund: (message: string) => Promise<DeliverBillResult>,
): Promise<DeliverBillResult> {
  let reply: VtpassReply;
  try {
    reply = await requery(existingRef);
  } catch (err: any) {
    await markTx(opts.transactionId, "processing");
    return { status: "pending", providerRef: existingRef };
  }
  if (reply.verdict === "DELIVERED") {
    await markTx(opts.transactionId, "completed");
    await captureCost(opts, reply);
    return { status: "delivered", providerRef: existingRef };
  }
  if (reply.verdict === "FAILED") {
    return doRefund("The network could not complete this top-up.");
  }
  await markTx(opts.transactionId, "processing");
  return { status: "pending", providerRef: existingRef };
}

// ── Reconciliation ───────────────────────────────────────────────────────────

/**
 * How long a `processing` VTpass vend may go unconfirmed before it is terminally resolved.
 *
 * Identical policy to psb-bills.ts, and for the identical reason. On the SANDBOX nothing was
 * really vended and no real money moved, so a row the test server will not confirm is simply
 * stuck and releasing it is unambiguously correct. On PRODUCTION it is a real money-policy
 * decision — refund and the customer may keep both the airtime and the money; wait and their cash
 * is held for a purchase nobody can account for — so production escalates loudly at 24h and moves
 * nothing automatically.
 */
const SANDBOX_TERMINAL_MS = Number.parseInt(process.env.VTPASS_SANDBOX_STUCK_MS ?? "1800000", 10);
const PRODUCTION_ESCALATE_MS = 24 * 60 * 60 * 1000;

export async function reconcilePendingBills(): Promise<void> {
  if (!vtpassConfigured()) return;

  const now = Date.now();
  const sandbox = vtpassSandboxMode();
  const terminalAfterMs = sandbox ? SANDBOX_TERMINAL_MS : PRODUCTION_ESCALATE_MS;
  const escalateBefore = new Date(now - terminalAfterMs);

  /*
   * Scoped by `bill_provider`, which is the reason that column exists. A VTpass reference cannot
   * be recomputed from the row, so unlike the other two reconcilers this one cannot identify its
   * own work by rebuilding a reference and seeing if it matches — it has to be told.
   */
  const stale = await db
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.billProvider, VTPASS_PROVIDER),
        eq(transactions.status, "processing"),
        inArray(transactions.type, SERVED_KINDS as unknown as string[]),
        lt(transactions.createdAt, new Date(now - 3 * 60 * 1000)),
      ),
    );
  // Deliberately not an early return: the self-heal pass at the bottom must run on every sweep,
  // not only when there also happens to be something pending. See the same note in psb-bills.ts.
  if (stale.length) {
    console.log(`[VtpassBillRecon] Checking ${stale.length} pending VTpass bill transaction(s)`);
  }

  for (const tx of stale) {
    try {
      const ref = tx.gatewayTransactionReference;
      if (!isVtpassRequestId(ref)) {
        /*
         * No usable reference. This should be impossible — the reference is written before the
         * call — so it means something cleared the column, and there is NO way to ask VTpass
         * about this vend. Loud, and left alone: a refund here would be a guess with a customer's
         * money, and a re-pay would be a second purchase.
         */
        console.error(
          `[VtpassBillRecon] CRITICAL: tx ${tx.id} is marked VTpass but its reference ` +
            `("${ref ?? "none"}") is not a VTpass request id — cannot requery. Needs manual review.`,
        );
        continue;
      }

      const reply = await requery(ref!);

      if (reply.verdict === "DELIVERED") {
        await db
          .update(transactions)
          .set({ status: "completed" })
          .where(and(eq(transactions.id, tx.id), eq(transactions.status, "processing")));
        const cost = reply.cost;
        if (cost) {
          await recordProviderCost({
            provider: VTPASS_PROVIDER,
            kind: tx.type,
            transactionId: tx.id,
            faceValue: cost.faceValue,
            commission: cost.commission,
            totalCharged: cost.totalCharged,
            // The debit on the row IS what the customer paid.
            customerPaid: Number(tx.amount),
            rate: cost.rate,
          });
        }
        console.log(`[VtpassBillRecon] tx ${tx.id} confirmed DELIVERED → completed`);
        continue;
      }

      if (reply.verdict === "FAILED") {
        // Conditional claim, so a concurrent pass or a late confirmation cannot double refund.
        const claimed = await db
          .update(transactions)
          .set({ status: "refunded" })
          .where(and(eq(transactions.id, tx.id), eq(transactions.status, "processing")))
          .returning({ id: transactions.id });
        if (claimed.length && tx.fromWalletId) {
          const did = await refundOnce(
            tx.id,
            tx.fromWalletId,
            Number(tx.amount),
            `Auto-refund: ${tx.type} #${tx.id} failed at provider`,
          );
          console.log(`[VtpassBillRecon] tx ${tx.id} FAILED → refunded=${did}`);
        }
        continue;
      }

      /*
       * Still unknown. Note that `015 INVALID REQUEST ID` lands here deliberately: it means
       * VTpass has no record of the reference, which — because we write the reference BEFORE the
       * call — genuinely can mean the request never arrived. It can equally mean their records
       * are lagging. Since "never arrived" is not provable, it is NOT auto-refunded; it ages into
       * the deadline branch below under the same policy as any other unconfirmed vend.
       */
      if (tx.createdAt && new Date(tx.createdAt) < escalateBefore) {
        if (sandbox) {
          const claimed = await db
            .update(transactions)
            .set({ status: "refunded" })
            .where(and(eq(transactions.id, tx.id), eq(transactions.status, "processing")))
            .returning({ id: transactions.id });
          if (claimed.length && tx.fromWalletId) {
            const did = await refundOnce(
              tx.id,
              tx.fromWalletId,
              Number(tx.amount),
              `Auto-refund: ${tx.type} #${tx.id} unconfirmed by VTpass sandbox`,
            );
            console.warn(
              `[VtpassBillRecon] SANDBOX: tx ${tx.id} (${tx.type}) unconfirmed after ` +
                `${Math.round(terminalAfterMs / 60000)}m — released, refunded=${did}`,
            );
          } else if (claimed.length) {
            console.warn(
              `[VtpassBillRecon] SANDBOX: tx ${tx.id} marked refunded but has no source wallet to credit`,
            );
          }
        } else {
          console.error(
            `[VtpassBillRecon] ESCALATION: tx ${tx.id} (${tx.type}) still unresolved after 24h — ` +
              `VTpass says ${reply.reason}. Needs manual reconciliation.`,
          );
        }
      }
    } catch (err: any) {
      console.error(`[VtpassBillRecon] Error reconciling tx ${tx.id}: ${err?.message}`);
    }
  }

  /*
   * Self-heal, matching the other two reconcilers: a row marked `refunded` with no matching
   * `REFUND-<id>` credit means the status write landed and the credit did not.
   */
  try {
    const rows: any = await db.execute(sql`
      SELECT t.id, t.from_wallet_id AS "fromWalletId", t.amount, t.type
      FROM transactions t
      WHERE t.status = 'refunded'
        AND t.bill_provider = ${VTPASS_PROVIDER}
        AND t.type IN ('airtime','data')
        AND NOT EXISTS (
          SELECT 1 FROM transactions r
          WHERE r.type = 'bill_refund'
            AND r.gateway_transaction_reference = 'REFUND-' || t.id::text
        )
    `);
    for (const r of (rows?.rows ?? rows ?? []) as any[]) {
      if (!r?.fromWalletId) continue;
      const did = await refundOnce(
        Number(r.id),
        Number(r.fromWalletId),
        Number(r.amount),
        `Auto-refund (self-heal): ${r.type} #${r.id}`,
      );
      console.warn(`[VtpassBillRecon] SELF-HEAL: re-issued missing refund for tx ${r.id} — credited=${did}`);
    }
  } catch (err: any) {
    console.error(`[VtpassBillRecon] self-heal pass failed: ${err?.message}`);
  }
}
