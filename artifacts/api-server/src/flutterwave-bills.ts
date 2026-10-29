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

import { flutterwavePlanPair } from "./billers/flutterwavePlanTag.js";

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

/**
 * Resolve Flutterwave's `billerCode`/`itemCode` pair for a product, or null when it cannot be
 * established — which the caller reports as `unconfigured`, BEFORE any request, so the chain may
 * safely try the next provider with nothing vended.
 *
 * ## Precedence, and why the catalogue comes first
 *
 * `scopedItemId` is this provider's own vend code, taken from `bill_catalogue_provider_mappings` by
 * `resolveVend` and narrowed to Flutterwave by `dispatchBill`. It wins, exactly as it does for 9PSB
 * in `resolveBillsItemId`.
 *
 * This adapter used to ignore it completely and read only the `bills_product_map_flw` control key.
 * That was the whole reason cable had no Flutterwave failover: an operator could map a bouquet to
 * Flutterwave in the admin catalogue, see it saved, and the vend would still report `unconfigured`
 * because delivery consulted a different table. Two sources of truth for the same fact, and the one
 * the UI wrote to was not the one delivery read. The control key remains as the fallback, because
 * airtime and data are outside the catalogue entirely (`BillCategoryKey` is cable and electricity
 * only) and are configured nowhere else.
 *
 * ## The composite
 *
 * Flutterwave addresses a product with two codes — `BIL099:AT099` — where 9PSB uses one. A catalogue
 * mapping stores `provider_biller_id` and `provider_product_code` in separate columns, and only the
 * product code reaches an adapter. So both shapes are accepted:
 *
 *   - `"BIL099:AT099"` — a complete pair, used as-is.
 *   - `"AT099"` — the item alone, combined with the biller code the control key already holds for
 *     this product. That is the useful case: the biller is stable per biller (DStv is always
 *     `BIL099`) while the item varies per package, so an operator adding a bouquet should not have
 *     to restate the biller to make it vendable.
 *
 * An item-only code with no known biller returns null rather than guessing. Guessing a biller code
 * would send a real vend to the wrong product.
 */
export interface BillerItem {
  billerCode: string;
  itemCode: string;
}

/** Why no pair could be chosen. Returned rather than logged so the decision is testable. */
export type BillerItemRefusal =
  | { reason: "NONE_CONFIGURED" }
  | { reason: "MALFORMED_CONFIGURED"; value: string }
  | { reason: "MALFORMED_CATALOGUE"; value: string }
  | { reason: "CATALOGUE_ITEM_WITHOUT_BILLER"; value: string };

/**
 * Choose the pair, given both sources. Pure — no database, no logging, no clock.
 *
 * Separated from `resolveBillerItem` because this is the whole decision, and a decision worth getting
 * right is worth testing without mocking a database connection to reach it.
 */
export function chooseBillerItem(
  configuredRaw: unknown,
  scopedItemId?: string | null,
): BillerItem | BillerItemRefusal {
  const configured = parsePair(configuredRaw);
  const scoped = scopedItemId === undefined || scopedItemId === null ? "" : String(scopedItemId).trim();

  if (scoped) {
    const pair = parsePair(scoped);
    if (pair) return pair;

    // Item-only: borrow the biller code from whatever the control key holds for this product.
    if (!scoped.includes(":")) {
      if (configured?.billerCode) return { billerCode: configured.billerCode, itemCode: scoped };
      return { reason: "CATALOGUE_ITEM_WITHOUT_BILLER", value: scoped };
    }
    return { reason: "MALFORMED_CATALOGUE", value: scoped };
  }

  if (configured) return configured;

  const raw = configuredRaw === undefined || configuredRaw === null ? "" : String(configuredRaw).trim();
  return raw ? { reason: "MALFORMED_CONFIGURED", value: raw } : { reason: "NONE_CONFIGURED" };
}

export function isBillerItem(result: BillerItem | BillerItemRefusal): result is BillerItem {
  return "itemCode" in result;
}

async function resolveBillerItem(
  kind: BillKind,
  productKey: string,
  scopedItemId?: string,
): Promise<BillerItem | null> {
  const map = await getProductMap();
  let raw = map[kind]?.[productKey];
  if ((!raw || !String(raw).trim()) && kind === "airtime") {
    raw = DEFAULT_AIRTIME_CODES[productKey.trim().toUpperCase()];
  }

  const chosen = chooseBillerItem(raw, scopedItemId);
  if (isBillerItem(chosen)) return chosen;

  const where = `${kind}/${productKey}`;
  switch (chosen.reason) {
    case "CATALOGUE_ITEM_WITHOUT_BILLER":
      console.error(
        `[FlwBills] the catalogue maps ${where} to Flutterwave item "${chosen.value}" but no biller ` +
          `code is known for it, and ${PRODUCT_MAP_KEY} has no entry to borrow one from. Reporting ` +
          `unconfigured rather than guessing a biller — set the mapping's provider_product_code to ` +
          `"billerCode:itemCode", or add the biller to ${PRODUCT_MAP_KEY}.`,
      );
      break;
    case "MALFORMED_CATALOGUE":
      console.error(
        `[FlwBills] catalogue mapping for ${where} is malformed: "${chosen.value}" — expected ` +
          `"billerCode:itemCode" or a bare itemCode.`,
      );
      break;
    case "MALFORMED_CONFIGURED":
      console.error(
        `[FlwBills] Malformed product map entry for ${where}: "${chosen.value}" — ` +
          `expected "billerCode:itemCode".`,
      );
      break;
    case "NONE_CONFIGURED":
      break;
  }
  return null;
}

/** `"billerCode:itemCode"` split into its halves, or null if it is not a complete pair. */
function parsePair(raw: unknown): BillerItem | null {
  const value = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!value) return null;
  const [billerCode, itemCode] = value.split(":");
  if (!billerCode?.trim() || !itemCode?.trim()) return null;
  return { billerCode: billerCode.trim(), itemCode: itemCode.trim() };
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

  // `opts.itemId` is already narrowed to Flutterwave by `dispatchBill` from the catalogue mapping.
  // A Flutterwave data bundle carries its own biller/item pair (`MTN:flw:BIL104:MD104`).
  const flwPlan =
    opts.kind === "data" ? flutterwavePlanPair(opts.productKey.split(":").slice(1).join(":")) : null;
  const mapping = flwPlan ?? (await resolveBillerItem(opts.kind, opts.productKey, opts.itemId));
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
        if (tx.type === "airtime" || tx.type === "data") {
          const { awardBillCashbackSafely } = await import("./cashback/engine.js");
          awardBillCashbackSafely(tx.id);
        }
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
