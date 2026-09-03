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
import type { ProviderName } from "./payment/types/IPaymentProvider";
import { providersFor } from "./payment/config/ProviderCapabilities";
import { runProviderChain } from "./payment/ProviderChain";

/**
 * The bill-vending implementations, keyed by provider.
 *
 * This registry is the ONLY place in the bill pipeline that knows a vendor name —
 * exactly as `PaymentProviderFactory` is the only place that knows adapter names.
 * `dispatchBill` below selects from it by CAPABILITY and never compares a name,
 * so the previous `MODE === "flutterwave"` style comparisons are gone.
 *
 * Both modules already expose an identical `deliverBill(opts) => DeliverBillResult`
 * signature, which is why no wrapping is needed. A new bill provider is added by
 * writing that one function and adding a line here.
 */
interface BillProviderImpl {
  deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult>;
  /** Whether credentials are present. An unusable provider is skipped, not tried. */
  readonly enabled: boolean;
}

const BILL_PROVIDERS: Partial<Record<ProviderName, BillProviderImpl>> = {
  psb: {
    deliverBill: (opts) => psb.deliverBill(opts),
    get enabled() { return psbVas.psbVasEnabled; },
  },
  flutterwave: {
    deliverBill: (opts) => flw.deliverBill(opts),
    get enabled() { return flutterwaveEnabled; },
  },
};

function billProviderEligible(name: ProviderName): boolean {
  return BILL_PROVIDERS[name]?.enabled === true;
}

console.log(
  `[Bills] chain: ${providersFor("bills").join(" → ")}` +
    ` | configured: ${Object.entries(BILL_PROVIDERS)
      .map(([name, impl]) => `${name}=${impl!.enabled ? "on" : "off"}`)
      .join(" ")}`,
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

/**
 * Provider selection. Separated so deliverBill owns the unconfigured/refund policy.
 *
 * ## The safety rule is UNCHANGED — only the vendor names are gone
 *
 * The old version encoded the rule with literal names: try 9PSB, and fall back to
 * Flutterwave only when 9PSB returned `"unconfigured"`. The rule itself was, and
 * remains, the important part:
 *
 *   unconfigured → the provider was disabled or the product unmapped, so NO
 *                  request was sent and no vend was attempted. Safe to try the
 *                  next provider.
 *   delivered    → done.
 *   refunded     → the provider confirmed failure and already reversed the wallet.
 *   pending      → a vend WAS accepted. Retrying elsewhere would double-spend.
 *
 * So `canFallBack` is exactly `status === "unconfigured"` and nothing else. Never
 * widen it. `runProviderChain` additionally refuses to fall back on a THROWN
 * error, matching the old code, which awaited the primary and let exceptions
 * propagate — an exception says nothing about whether a vend started.
 *
 * A provider without credentials is SKIPPED rather than attempted, which is not a
 * fallback: nothing was tried, so there is nothing to double.
 */
async function dispatchBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  const outcome = await runProviderChain<DeliverBillResult>({
    capability: "bills",
    isEligible: billProviderEligible,
    attempt: (provider) => BILL_PROVIDERS[provider]!.deliverBill(opts),
    // THE safety rule. See the block comment above before touching this.
    canFallBack: (result) => result.status === "unconfigured",
    onFallback: ({ from, to }) => {
      console.log(
        `[Bills] ${from} unconfigured for ${opts.kind}/${opts.productKey} ` +
          `(tx ${opts.transactionId}) — falling back to ${to}`,
      );
    },
    onSkip: (provider) => {
      console.log(`[Bills] ${provider} skipped for tx ${opts.transactionId} — not configured`);
    },
  }).catch((err) => {
    /*
     * No eligible provider at all is a configuration fault, not a vend outcome.
     * Report it as `unconfigured` so the caller's existing policy applies — the
     * wallet is already debited, and `deliverBill` refunds on this status. That is
     * the same outcome the old code produced when neither provider was enabled.
     */
    if (err instanceof Error && err.name === "NoEligibleProviderError") {
      console.error(`[Bills] ${err.message} (tx ${opts.transactionId})`);
      return {
        result: { status: "unconfigured" as const, message: err.message } as DeliverBillResult,
        servedBy: null,
        attempted: [],
        skipped: [],
      };
    }
    throw err;
  });

  return outcome.result;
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

/**
 * Verify a meter / smartcard holder before the money moves.
 *
 * 9PSB-only, deliberately: the Flutterwave path has no equivalent lookup, and
 * `verifyBillerCustomer` already answers `unsupported` when it cannot ask — which the
 * client treats as silence rather than as a verdict. So a deployment on the fallback
 * provider simply gets no name shown, exactly as before, instead of a spurious warning
 * that a valid meter is wrong.
 */
export type VerifyCustomerResult = psb.VerifyCustomerResult;
export const verifyBillerCustomer = (opts: {
  kind: "electricity" | "cable";
  productKey: string;
  customerId: string;
  itemId?: string;
}) => psb.verifyBillerCustomer(opts);

export const getProductMap = () => psb.getProductMap();
export const setProductMap = (map: psb.ProductMap) => psb.setProductMap(map);

export const getFlutterwaveProductMap = () => flw.getProductMap();
export const setFlutterwaveProductMap = (map: flw.ProductMap) => flw.setProductMap(map);

// ── Reconciliation ───────────────────────────────────────────────────────────
// Each provider's reconciler claims only its own reference namespace
// (`9P…` vs `FW…`), so running both is safe and non-overlapping.

/**
 * Reconcile pending vends across every configured bill provider.
 *
 * Iterates the registry rather than naming two vendors, so a provider added to
 * `BILL_PROVIDERS` is reconciled automatically instead of being silently skipped —
 * an unreconciled pending vend is money in limbo, so "forgot to add it here" is a
 * failure mode worth designing out.
 *
 * Reconciliation passes are independent: one provider's failure must not stop the
 * others, so each is caught separately (as before).
 */
const BILL_RECONCILERS: Partial<Record<ProviderName, () => Promise<void>>> = {
  psb: () => psb.reconcilePendingBills(),
  flutterwave: () => flw.reconcilePendingBills(),
};

export const reconcilePendingBills = async () => {
  for (const [name, reconcile] of Object.entries(BILL_RECONCILERS) as Array<
    [ProviderName, () => Promise<void>]
  >) {
    if (!billProviderEligible(name)) continue;
    await reconcile().catch((e: any) =>
      console.error(`[BillRecon] ${name} pass failed:`, e?.message),
    );
  }
};

/**
 * The configured bill chain, for diagnostics.
 *
 * Was `MODE` — a three-valued string ("9psb" | "flutterwave" | "auto") that
 * conflated *which* providers were in play with *whether* fallback was enabled.
 * The chain expresses both directly: one entry means no fallback, two or more
 * means fallback in that order.
 */
export const activeBillProviders = (): ProviderName[] => providersFor("bills");
