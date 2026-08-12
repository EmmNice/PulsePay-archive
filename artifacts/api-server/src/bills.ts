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
export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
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
