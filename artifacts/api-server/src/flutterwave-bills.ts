import { db } from "./db";
import { bankControls, transactions } from "@workspace/db";
import { eq, and, inArray, isNull, lt, or } from "drizzle-orm";
import { storage } from "./storage";
import { isDuplicateRefund } from "./refundGuard";
import { claimBillRefund, markBillRefunded } from "./bills/outcomeRecord.js";
import {
  flutterwaveEnabled,
  validateBillCustomer,
  vendBill,
  getBillStatus,
  getBillCategories,
  isIndeterminateFlwError,
  FLW_ELECTRICITY_BILLERS,
} from "./flutterwave";

const PRODUCT_MAP_KEY = "bills_product_map_flw";

export type BillKind = "airtime" | "data" | "electricity" | "cable";

const KIND_PREFIX: Record<BillKind, string> = {
  airtime: "A",
  data: "D",
  electricity: "E",
  cable: "C",
};

export function billReference(kind: BillKind, txId: number): string {
  return `FW${KIND_PREFIX[kind]}${txId}`;
}

export const billProviderEnabled = flutterwaveEnabled;

export type ProductMap = Partial<Record<BillKind, Record<string, string>>>;

export async function getProductMap(): Promise<ProductMap> {
  const [row] = await db
    .select({ value: bankControls.value })
    .from(bankControls)
    .where(eq(bankControls.key, PRODUCT_MAP_KEY));
  if (!row?.value) return {};
  try {
    return JSON.parse(row.value) as ProductMap;
  } catch (err: any) {
    console.error(
      `[FlwBillsConfig] CRITICAL: ${PRODUCT_MAP_KEY} is not valid JSON — ` +
        `Flutterwave bill delivery is DISABLED until fixed. ${err?.message}`,
    );
    return {};
  }
}

export async function setProductMap(map: ProductMap): Promise<void> {
  const value = JSON.stringify(map ?? {});
  JSON.parse(value);
  await db
    .insert(bankControls)
    .values({ key: PRODUCT_MAP_KEY, value })
    .onConflictDoUpdate({ target: bankControls.key, set: { value, updatedAt: new Date() } });
}

export const DEFAULT_AIRTIME_CODES: Record<string, string> = {
  MTN: "BIL099:AT099",
  GLO: "BIL102:AT102",
  AIRTEL: "BIL100:AT100",
  "9MOBILE": "BIL103:AT103",
};

async function resolveBillerItem(
  kind: BillKind,
  productKey: string,
): Promise<{ billerCode: string; itemCode: string } | null> {
  const map = await getProductMap();
  let raw = map[kind]?.[productKey];
  if ((!raw || !String(raw).trim()) && kind === "airtime") {
    raw = DEFAULT_AIRTIME_CODES[productKey.trim().toUpperCase()];
  }
  if (!raw || !String(raw).trim()) return null;
  const [billerCode, itemCode] = String(raw).trim().split(":");
  if (!billerCode || !itemCode) {
    console.error(
      `[FlwBills] Malformed product map entry for ${kind}/${productKey}: "${raw}" — ` +
        `expected "billerCode:itemCode".`,
    );
    return null;
  }
  return { billerCode, itemCode };
}

async function markTx(txId: number, status: string, providerRef?: string) {
  const set: Record<string, any> = { status };
  if (providerRef) {
    set.gatewayTransactionReference = providerRef;
    set.billProvider = "flutterwave";
  }
  await db.update(transactions).set(set).where(eq(transactions.id, txId));
}

async function refundOnce(
  txId: number,
  walletId: number,
  amount: number,
  note: string,
): Promise<boolean> {
  const refundRef = `REFUND-${txId}`;
  try {
    await storage.creditWallet(walletId, amount, note, "bill_refund", {
      gatewayReference: refundRef,
    });
    return true;
  } catch (err: any) {
    if (isDuplicateRefund(err)) return false;
    throw err;
  }
}

async function pollBillStatus(
  reference: string,
  attempts = 3,
  delayMs = 1500,
): Promise<"SUCCESS" | "FAILED" | "PENDING"> {
  for (let i = 0; i < attempts; i++) {
    await new Promise((r) => setTimeout(r, delayMs));
    try {
      const s = await getBillStatus(reference);
      if (s.status === "SUCCESS" || s.status === "FAILED") return s.status;
    } catch {
    }
  }
  return "PENDING";
}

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
  providerCost?: number;
  emailAddress?: string;
  phoneNumber?: string;
  userId?: string;
}

export interface DeliverBillResult {
  status: "unconfigured" | "delivered" | "pending" | "refunded";
  providerRef?: string;
  token?: string;
  message?: string;
}

export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  if (!flutterwaveEnabled) return { status: "unconfigured" };

  const mapping = await resolveBillerItem(opts.kind, opts.productKey);
  if (!mapping) return { status: "unconfigured" };

  const reference = billReference(opts.kind, opts.transactionId);

  const doRefund = async (message: string, evidence: string): Promise<DeliverBillResult> => {
    await markBillRefunded({
      transactionId: opts.transactionId,
      provider: "flutterwave",
      evidence,
      note:
        `Flutterwave declined ${opts.kind}/${opts.productKey} for ${reference} (${evidence}). ` +
        `Wallet refunded in full.`,
    });
    await refundOnce(opts.transactionId, opts.walletId, opts.refundAmount, opts.refundNote);
    return { status: "refunded", message };
  };

  try {
    if (opts.needsValidation) {
      const v = await validateBillCustomer({
        billerCode: mapping.billerCode,
        itemCode: mapping.itemCode,
        customer: opts.customerId,
      });
      if (!v.valid) {
        return doRefund(
          "We could not verify that number. Your wallet has been refunded.",
          `customer validation failed for ${mapping.billerCode}/${mapping.itemCode}`,
        );
      }
    }

    const vr = await vendBill({
      billerCode: mapping.billerCode,
      itemCode: mapping.itemCode,
      customerId: opts.customerId,
      amountNgn: opts.amount,
      reference,
    });

    if (vr.status === "SUCCESS") {
      await markTx(opts.transactionId, "completed", vr.providerRef || reference);
      return {
        status: "delivered",
        providerRef: vr.providerRef || reference,
        token: vr.token,
      };
    }
    if (vr.status === "FAILED") {
      return doRefund(
        "This payment did not go through. Your wallet has been refunded.",
        `vend returned ${vr.status}`,
      );
    }

    const final = await pollBillStatus(reference);
    if (final === "SUCCESS") {
      await markTx(opts.transactionId, "completed", reference);
      return { status: "delivered", providerRef: reference };
    }
    if (final === "FAILED") {
      return doRefund(
        "This payment did not go through. Your wallet has been refunded.",
        `status requery returned ${final}`,
      );
    }
    await markTx(opts.transactionId, "processing", reference);
    return { status: "pending", providerRef: reference };
  } catch (err: any) {
    if (!isIndeterminateFlwError(err)) {
      return doRefund(
        "This payment could not be completed. Your wallet has been refunded.",
        `vend rejected (HTTP ${err?.httpStatus ?? "?"})` + (err?.message ? ` — ${err.message}` : ""),
      );
    }
    const final = await pollBillStatus(reference, 2, 1500);
    if (final === "SUCCESS") {
      await markTx(opts.transactionId, "completed", reference);
      return { status: "delivered", providerRef: reference };
    }
    if (final === "FAILED") {
      return doRefund(
        "This payment did not go through. Your wallet has been refunded.",
        `vend threw (indeterminate) and requery returned ${final}`,
      );
    }
    await markTx(opts.transactionId, "processing", reference);
    return { status: "pending", providerRef: reference };
  }
}

export function getBillerCategories() {
  return getBillCategories();
}

export function getElectricityBillers() {
  return FLW_ELECTRICITY_BILLERS;
}

const BILL_TYPES: BillKind[] = ["airtime", "data", "electricity", "cable"];

export async function reconcilePendingBills(): Promise<void> {
  if (!flutterwaveEnabled) return;

  const now = Date.now();
  const olderThan = new Date(now - 3 * 60 * 1000);

  const stale = await db
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.status, "processing"),
        inArray(transactions.type, BILL_TYPES as unknown as string[]),
        lt(transactions.createdAt, olderThan),
        or(isNull(transactions.billProvider), eq(transactions.billProvider, "flutterwave")),
      ),
    );
  if (!stale.length) return;

  const mine = stale.filter((tx: any) =>
    String(tx.gatewayTransactionReference || "").startsWith("FW"),
  );
  if (!mine.length) return;

  console.log(`[FlwBillRecon] Checking ${mine.length} pending bill transaction(s)`);

  for (const tx of mine) {
    try {
      const ref = String((tx as any).gatewayTransactionReference || "");
      if (!ref) continue;

      const s = await getBillStatus(ref);
      if (s.status === "SUCCESS") {
        await markTx(tx.id, "completed", ref);
        console.log(`[FlwBillRecon] tx ${tx.id} → completed`);
        continue;
      }
      if (s.status === "FAILED") {
        const walletId = (tx as any).fromWalletId;
        const amount = Number((tx as any).amount);
        if (walletId && amount > 0) {
          const claimed = await claimBillRefund({
            transactionId: tx.id,
            provider: "flutterwave",
            evidence: `status requery returned ${s.status}`,
            note:
              `Flutterwave reported ${s.status} on requery of reference ${ref}. ` +
              `Wallet refunded in full by the reconciler.`,
          });
          if (!claimed) {
            console.log(`[FlwBillRecon] tx ${tx.id} was already resolved by another pass — leaving it.`);
            continue;
          }
          const credited = await refundOnce(
            tx.id,
            walletId,
            amount,
            `Refund — bill payment failed (tx ${tx.id})`,
          );
          console.log(
            `[FlwBillRecon] tx ${tx.id} → refunded (credit ${credited ? "issued" : "already existed"})`,
          );
        }
        continue;
      }
    } catch (err: any) {
      console.error(`[FlwBillRecon] tx ${tx.id} check failed: ${err?.message}`);
    }
  }
}
