import { eq } from "drizzle-orm";
import { transactions } from "@workspace/db";
import { db } from "./db";
import { storage } from "./storage";
import * as psb from "./psb-bills";
import * as flw from "./flutterwave-bills";
import * as vtpass from "./vtpass-bills";
import * as vtpassApi from "./vtpass";
import { verifyVtpassCustomer } from "./billers/vtpassCatalogue";
import * as psbVas from "./psb-vas";
import { flutterwaveEnabled } from "./flutterwave";
import type { ProviderName } from "./payment/types/IPaymentProvider";
import { providersFor } from "./payment/config/ProviderCapabilities";
import {
  buildBillsRoutingSnapshot,
  isBillProviderUsable,
  recordBillOutcome,
} from "./bills/providerHealth.js";
import { markBillRefunded } from "./bills/outcomeRecord.js";
import { logSecurityEvent } from "./securityTelemetry.js";
import { runProviderChain } from "./payment/ProviderChain";
import { isDuplicateRefund } from "./refundGuard";

interface BillProviderImpl {
  deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult>;
  readonly enabled: boolean;
}

const BILL_PROVIDERS: Partial<Record<ProviderName, BillProviderImpl>> = {
  psb: {
    deliverBill: (opts) => psb.deliverBill(opts),
    get enabled() { return psbVas.psbVasEnabled; },
  },
  vtpass: {
    deliverBill: (opts) => vtpass.deliverBill(opts),
    get enabled() { return vtpass.billProviderEnabled(); },
  },
  flutterwave: {
    deliverBill: (opts) => flw.deliverBill(opts),
    get enabled() { return flutterwaveEnabled; },
  },
};

function billProviderEligible(name: ProviderName): boolean {
  return BILL_PROVIDERS[name]?.enabled === true;
}

export function logBillChain(): void {
  console.log(
    `[Bills] chain: ${providersFor("bills").join(" → ")}` +
      ` | configured: ${Object.entries(BILL_PROVIDERS)
        .map(([name, impl]) => `${name}=${impl!.enabled ? "on" : "off"}`)
        .join(" ")}`,
  );
}

export type DeliverBillOpts = psb.DeliverBillOpts;
export type DeliverBillResult = psb.DeliverBillResult;
export type BillKind = psb.BillKind;

async function refundUnvended(opts: DeliverBillOpts): Promise<boolean> {
  try {
    await markBillRefunded({
      transactionId: opts.transactionId,
      provider: null,
      evidence: "no eligible provider",
      note:
        `No configured or healthy provider serves ${opts.kind}/${opts.productKey}, so no vend was ` +
        `attempted. Wallet refunded in full.`,
    });
    await storage.creditWallet(
      opts.walletId,
      opts.refundAmount,
      opts.refundNote,
      "bill_refund",
      { gatewayReference: `REFUND-${opts.transactionId}` },
    );
    return true;
  } catch (err: any) {
    if (isDuplicateRefund(err)) return true;
    console.error(
      `[Bills] REFUND FAILED for unvended tx ${opts.transactionId} ` +
        `(wallet ${opts.walletId}, ₦${opts.refundAmount}) — MANUAL ACTION REQUIRED: ` +
        `${String(err?.message ?? err)}`,
    );
    return false;
  }
}

export { isDuplicateRefund } from "./refundGuard";

function reportRefundedBill(
  opts: DeliverBillOpts,
  evidence: string,
  refundSucceeded: boolean,
): void {
  logSecurityEvent("bill_auto_refunded", {
    userId: opts.userId ?? null,
    ...(refundSucceeded ? {} : { severity: "high" as const }),
    details:
      `${opts.kind}/${opts.productKey} tx ${opts.transactionId} refunded: ${evidence}. ` +
      (refundSucceeded
        ? `Wallet ${opts.walletId} credited ₦${opts.refundAmount}.`
        : `REFUND FAILED — wallet ${opts.walletId} is still short ₦${opts.refundAmount} and needs manual credit.`),
  }).catch(() => {});
}

export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  const result = await dispatchBill(opts);

  if (result.status === "unconfigured") {
    const refunded = await refundUnvended(opts);
    console.warn(
      `[Bills] No provider configured for ${opts.kind}/${opts.productKey} ` +
        `(tx ${opts.transactionId}) — ${refunded ? "wallet refunded" : "REFUND FAILED"}. ` +
        `Map this product under /api/admin/bills/mapping.`,
    );
    reportRefundedBill(opts, "no eligible provider for this product", refunded);
    return {
      status: "refunded",
      message: refunded
        ? `We cannot process ${opts.kind} payments just yet. Nothing has been charged to your wallet.`
        : `${opts.kind} is not configured and the automatic refund failed. Support has been alerted.`,
    };
  }

  if (result.status === "refunded") {
    reportRefundedBill(opts, result.message ?? "provider declined the vend", true);
  }

  return result;
}

async function dispatchBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  const chain = providersFor("bills");

  const outcome = await runProviderChain<DeliverBillResult>({
    capability: "bills",
    isEligible: (provider) => isBillProviderUsable(provider, chain, billProviderEligible, opts.kind),
    attempt: async (provider) => {
      const scopedItemId = opts.providerItemIds?.[provider] ?? opts.itemId;
      const scoped = scopedItemId === opts.itemId ? opts : { ...opts, itemId: scopedItemId };
      const result = await BILL_PROVIDERS[provider]!.deliverBill(scoped);
      recordBillOutcome(provider, result.status, result.message, {
        indeterminate: result.indeterminate === true,
        kind: opts.kind,
        actorKey: String(opts.walletId),
      });
      return result;
    },
    canFallBack: (result) => result.status === "unconfigured",
    onFallback: ({ from, to }) => {
      console.log(
        `[Bills] ${from} unconfigured for ${opts.kind}/${opts.productKey} ` +
          `(tx ${opts.transactionId}) — falling back to ${to}`,
      );
    },
    onSkip: (provider) => {
      const why = billProviderEligible(provider) ? "unhealthy" : "not configured";
      console.log(`[Bills] ${provider} skipped for tx ${opts.transactionId} — ${why}`);
    },
  }).catch((err) => {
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

export const getBillerCategories = () => psbVas.getCategories();
export const listBillers = (categoryId: string) => psbVas.getCategoryBillers(categoryId);
export const getBillerProducts = (billerId: string) => psbVas.getBillerFields(billerId);

export const getFlutterwaveBillerCategories = () => flw.getBillerCategories();
export const getFlutterwaveElectricityBillers = () => flw.getElectricityBillers();

export type VerifyCustomerResult = psb.VerifyCustomerResult;

export type VerifiableBillKind = "electricity" | "cable" | "broadband";

export async function verifyBillerCustomer(opts: {
  kind: VerifiableBillKind;
  productKey: string;
  customerId: string;
  itemId?: string;
}): Promise<VerifyCustomerResult> {
  const verifiers: Partial<Record<ProviderName, () => Promise<VerifyCustomerResult>>> = {
    psb: () =>
      opts.kind === "broadband"
        ? Promise.resolve<VerifyCustomerResult>({ status: "unsupported" })
        : psb.verifyBillerCustomer({ ...opts, kind: opts.kind }),
    vtpass: async () => {
      const r = await verifyVtpassCustomer({
        kind: opts.kind,
        productKey: opts.productKey,
        customerId: opts.customerId,
      });
      switch (r.outcome) {
        case "ok":
          return {
            status: "ok",
            customerName: r.customerName ?? "",
            detail:
              [
                r.address,
                r.currentPackage ? `Current: ${r.currentPackage}` : null,
                r.renewalAmount ? `Renewal ₦${r.renewalAmount.toLocaleString("en-NG")}` : null,
                r.dueDate ? `Due ${String(r.dueDate).slice(0, 10)}` : null,
              ]
                .filter(Boolean)
                .join(" · ") || undefined,
          };
        case "not_found":
          return { status: "not_found" };
        case "unavailable":
          return { status: "unavailable", reason: "We could not check that number just now." };
        default:
          return { status: "unsupported" };
      }
    },
    flutterwave: async () => ({ status: "unsupported" }),
  };

  let lastUnavailable: VerifyCustomerResult | null = null;
  for (const name of providersFor("bills")) {
    if (!billProviderEligible(name)) continue;
    const verify = verifiers[name];
    if (!verify) continue;
    const result = await verify().catch(
      (err: any): VerifyCustomerResult => ({
        status: "unavailable",
        reason: String(err?.message ?? "lookup failed"),
      }),
    );
    if (result.status === "ok" || result.status === "not_found") return result;
    if (result.status === "unavailable") lastUnavailable = result;
  }
  return lastUnavailable ?? { status: "unsupported" };
}

export const getProductMap = () => psb.getProductMap();
export const setProductMap = (map: psb.ProductMap) => psb.setProductMap(map);

export const getFlutterwaveProductMap = () => flw.getProductMap();
export const setFlutterwaveProductMap = (map: flw.ProductMap) => flw.setProductMap(map);

export const getVtpassProductMap = () => vtpass.getProductMap();
export const setVtpassProductMap = (map: vtpass.VtpassProductMap) => vtpass.setProductMap(map);
export const getVtpassVariations = (serviceID: string) => vtpassApi.serviceVariations(serviceID);

type BillReconciler = {
  run: () => Promise<void>;
  /** Maintenance still has useful work when this provider cannot accept new vends. */
  runWhenVendingDisabled?: boolean;
};

const BILL_RECONCILERS: Partial<Record<ProviderName, BillReconciler>> = {
  psb: {
    run: () => psb.reconcilePendingBills(),
    // Repairs database-only missing refunds and can recover stored historical references.
    runWhenVendingDisabled: true,
  },
  vtpass: { run: () => vtpass.reconcilePendingBills() },
  flutterwave: { run: () => flw.reconcilePendingBills() },
};

export const reconcilePendingBills = async () => {
  for (const [name, reconciler] of Object.entries(BILL_RECONCILERS) as Array<
    [ProviderName, BillReconciler]
  >) {
    if (!reconciler.runWhenVendingDisabled && !billProviderEligible(name)) continue;
    await reconciler.run().catch((e: any) =>
      console.error(`[BillRecon] ${name} pass failed:`, e?.message),
    );
  }
};

export const activeBillProviders = (): ProviderName[] => providersFor("bills");

export const billsRoutingSnapshot = () =>
  buildBillsRoutingSnapshot(providersFor("bills"), billProviderEligible);

export async function recentBillVends(limit = 10): Promise<
  { at: string | null; kind: string; provider: string | null; status: string }[]
> {
  const { transactions } = await import("@workspace/db");
  const { db } = await import("./db.js");
  const { desc, inArray } = await import("drizzle-orm");

  const rows = await db
    .select({
      at: transactions.createdAt,
      kind: transactions.type,
      provider: transactions.billProvider,
      status: transactions.status,
    })
    .from(transactions)
    .where(inArray(transactions.type, ["airtime", "data", "electricity", "cable"]))
    .orderBy(desc(transactions.createdAt))
    .limit(Math.min(Math.max(limit, 1), 25))
    .catch((err: any) => {
      console.warn(`[Bills] could not read recent vends: ${err?.message}`);
      return [] as { at: Date | null; kind: string; provider: string | null; status: string }[];
    });

  return rows.map((r) => ({
    at: r.at ? new Date(r.at).toISOString() : null,
    kind: r.kind,
    provider: r.provider,
    status: r.status,
  }));
}
