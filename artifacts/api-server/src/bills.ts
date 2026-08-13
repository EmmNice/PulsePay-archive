/**
 * Bills provider dispatcher — 9PSB VAS (primary) with Flutterwave (fallback).
 *
 * Monnify was removed entirely on 2026-08-12. Flutterwave was explicitly
 * authorized as the bill-payment fallback by the product owner on the same day.
 *
 * ── Fallback safety (read this before changing deliverBill) ──────────────────
 * Falling back is only safe when the primary provider provably did NOT attempt
 * a vend. `deliverBill` returns "unconfigured" precisely in that case: the
 * provider is disabled or the product isn't mapped, so no request was ever sent
 * and the wallet is still in its debited-but-undelivered state.
 *
 * Every other status means 9PSB owns the outcome:
 *   delivered → done.
 *   refunded  → 9PSB confirmed failure and already reversed the wallet.
 *   pending   → a vend WAS accepted; retrying elsewhere would double-spend.
 *
 * So we fall back ONLY on "unconfigured". Never widen that condition.
 *
 * Selection can be pinned with BILL_PROVIDER:
 *   BILL_PROVIDER=9psb        → 9PSB only, no fallback
 *   BILL_PROVIDER=flutterwave → Flutterwave only
 *   BILL_PROVIDER=auto        → 9PSB, falling back to Flutterwave (default)
 */
import { eq } from "drizzle-orm";
import { transactions } from "@workspace/db";
import { db } from "./db";
import { storage } from "./storage";
import * as psb from "./psb-bills";
import * as flw from "./flutterwave-bills";
import * as psbVas from "./psb-vas";
import { flutterwaveEnabled } from "./flutterwave";

type Mode = "9psb" | "flutterwave" | "auto";

const RAW = (process.env.BILL_PROVIDER || "auto").trim().toLowerCase();
const MODE: Mode = RAW === "9psb" ? "9psb" : RAW === "flutterwave" || RAW === "flw" ? "flutterwave" : "auto";

console.log(
  `[Bills] Mode: ${MODE}` +
    (MODE === "auto" ? " (9PSB VAS primary → Flutterwave fallback)" : "") +
    ` | 9PSB VAS=${psbVas.psbVasEnabled ? "on" : "off"} Flutterwave=${flutterwaveEnabled ? "on" : "off"}`,
);

/** Shared shape — both providers implement this identically. */
export type DeliverBillOpts = psb.DeliverBillOpts;
export type DeliverBillResult = psb.DeliverBillResult;
export type BillKind = psb.BillKind;

/**
 * Deliver a bill. The caller has ALREADY debited the wallet.
 *
 * Contract preserved from both underlying modules:
 *   - confirmed failure → wallet refunded, tx marked `refunded`
 *   - uncertain outcome → tx marked `processing`, NEVER refunded
 *   - never both delivered and refunded
 */
/**
 * Refund a bill no provider could even attempt.
 *
 * The caller debits the wallet BEFORE calling deliverBill, so an `unconfigured`
 * result means the customer has paid and nothing was vended. Previously that
 * status propagated to the route, which only refunded on `"refunded"` — so the
 * money was silently retained, the transaction stayed `completed`, and the API
 * still answered 201. Returning it is the only honest outcome.
 *
 * Exactly-once by construction: the credit carries the `REFUND-<txId>` gateway
 * reference, and the partial unique index `uniq_bill_refund_ref` rejects a second
 * one, so a retry cannot double-credit.
 */
async function refundUnvended(opts: DeliverBillOpts): Promise<boolean> {
  try {
    await db
      .update(transactions)
      .set({ status: "refunded" })
      .where(eq(transactions.id, opts.transactionId));
    await storage.creditWallet(
      opts.walletId,
      opts.refundAmount,
      opts.refundNote,
      "bill_refund",
      { gatewayReference: `REFUND-${opts.transactionId}` },
    );
    return true;
  } catch (err: any) {
    // A unique violation means the refund already happened — that is success, not
    // failure. Anything else needs a human, so it must be loud.
    if (isDuplicateRefund(err)) return true;
    console.error(
      `[Bills] REFUND FAILED for unvended tx ${opts.transactionId} ` +
        `(wallet ${opts.walletId}, ₦${opts.refundAmount}) — MANUAL ACTION REQUIRED: ` +
        `${String(err?.message ?? err)}`,
    );
    return false;
  }
}

/**
 * Was this failure the exactly-once refund guard doing its job?
 *
 * Classified by the Postgres error code, not by message text: Drizzle wraps driver
 * errors so `err.message` is only "Failed query: insert into …" and never mentions
 * the constraint. Matching on text made a correctly-prevented double refund log
 * "MANUAL ACTION REQUIRED", which is a false alarm that would wake somebody up for
 * a system behaving exactly as designed.
 */
function isDuplicateRefund(err: unknown): boolean {
  let e: any = err;
  for (let depth = 0; depth < 5 && e != null; depth++) {
    if (e.code === "23505") return true;                       // unique_violation
    if (typeof e.constraint === "string" && e.constraint.includes("uniq_bill_refund_ref")) return true;
    if (typeof e.message === "string" && /duplicate key|uniq_bill_refund_ref/i.test(e.message)) return true;
    e = e.cause;
  }
  return false;
}

export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  const result = await dispatchBill(opts);

  // No provider could attempt a vend. The wallet is already debited, so give it
  // back rather than reporting a success the customer never received.
  if (result.status === "unconfigured") {
    const refunded = await refundUnvended(opts);
    console.warn(
      `[Bills] No provider configured for ${opts.kind}/${opts.productKey} ` +
        `(tx ${opts.transactionId}) — ${refunded ? "wallet refunded" : "REFUND FAILED"}. ` +
        `Map this product under /api/admin/bills/mapping.`,
    );
    return {
      status: "refunded",
      message: refunded
        ? `${opts.kind} is not configured for this provider yet. You have been refunded.`
        : `${opts.kind} is not configured and the automatic refund failed. Support has been alerted.`,
    };
  }

  return result;
}

/** Provider selection. Separated so deliverBill owns the unconfigured/refund policy. */
async function dispatchBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  if (MODE === "flutterwave") {
    return flw.deliverBill(opts);
  }

  const primary = await psb.deliverBill(opts);

  if (MODE === "9psb") return primary;

  // auto: fall back ONLY when 9PSB provably never attempted a vend.
  if (primary.status !== "unconfigured") return primary;

  if (!flutterwaveEnabled) return primary;

  console.log(
    `[Bills] 9PSB unconfigured for ${opts.kind}/${opts.productKey} (tx ${opts.transactionId}) ` +
      `— falling back to Flutterwave`,
  );
  return flw.deliverBill(opts);
}

// ── Admin catalog browsing ───────────────────────────────────────────────────
// 9PSB's discovery flow is categories → billers → fields; Flutterwave exposes
// a flat bill-categories list. Both are surfaced so admins can build the
// product maps for whichever provider they intend to use.

export const getBillerCategories = () => psbVas.getCategories();
export const listBillers = (categoryId: string) => psbVas.getCategoryBillers(categoryId);
export const getBillerProducts = (billerId: string) => psbVas.getBillerFields(billerId);

/** Flutterwave's own catalog, for building the Flutterwave product map. */
export const getFlutterwaveBillerCategories = () => flw.getBillerCategories();
export const getFlutterwaveElectricityBillers = () => flw.getElectricityBillers();

// ── Product maps (per-provider; they use different code shapes) ───────────────

export const getProductMap = () => psb.getProductMap();
export const setProductMap = (map: psb.ProductMap) => psb.setProductMap(map);

export const getFlutterwaveProductMap = () => flw.getProductMap();
export const setFlutterwaveProductMap = (map: flw.ProductMap) => flw.setProductMap(map);

// ── Reconciliation ───────────────────────────────────────────────────────────
// Each provider's reconciler claims only its own reference namespace
// (`9P…` vs `FW…`), so running both is safe and non-overlapping.

export const reconcilePendingBills = async () => {
  await psb.reconcilePendingBills().catch((e: any) =>
    console.error("[BillRecon] 9PSB pass failed:", e?.message),
  );
  if (flutterwaveEnabled) {
    await flw.reconcilePendingBills().catch((e: any) =>
      console.error("[BillRecon] Flutterwave pass failed:", e?.message),
    );
  }
};

export const activeBillProvider = MODE;
