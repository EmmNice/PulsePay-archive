/**
 * server/flutterwave-bills.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Flutterwave Bills orchestrator — airtime, data, electricity, cable.
 *
 * Role: FALLBACK bill provider. 9PSB VAS is primary; this module is used when
 * 9PSB is unconfigured or reports itself unavailable (see bills.ts).
 *
 * Mirrors the money-safety contract of psb-bills.ts EXACTLY so it is a drop-in
 * behind the same deliverBill() call sites:
 *   - The caller ALWAYS debits the wallet first, then calls deliverBill().
 *   - On a CONFIRMED provider failure, we atomically refund the wallet and mark
 *     the debit transaction `refunded`.
 *   - On an UNCERTAIN outcome we NEVER refund — mark `processing` and let the
 *     reconciliation worker finalize. We can never both deliver AND refund.
 *   - Refund credits reuse the deterministic `REFUND-<txId>` reference, so they
 *     stay exactly-once no matter which provider handled the vend.
 *
 * Reference namespace: `FW<KIND><txId>` — distinct from 9PSB's `9P<KIND><txId>`
 * so the two providers' references can never collide during a mixed-mode
 * migration window.
 */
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

/** Deterministic, unique-per-transaction reference (idempotency key). */
export function billReference(kind: BillKind, txId: number): string {
  return `FW${KIND_PREFIX[kind]}${txId}`;
}

/** Uniform name consumed by the bills dispatcher. */
export const billProviderEnabled = flutterwaveEnabled;

// ── Product mapping (admin-configurable, stored in bank_controls) ─────────────
//
// Flutterwave vends via biller_code + item_code. PulsePay's existing product
// keys are mapped to `billerCode:itemCode` pairs, e.g.:
//   { "airtime":     { "MTN": "BIL099:AT099" },
//     "data":        { "MTN:1gb": "BIL102:MD102" },
//     "electricity": { "ikeja-electric:prepaid": "BIL113:CB113" },
//     "cable":       { "dstv:compact": "BIL121:CB121" } }
// Admins discover real codes via GET /api/admin/bills/catalog.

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
    // Corrupt config must be LOUD — otherwise vending silently stops while
    // wallets keep getting debited into the manual/pending path.
    console.error(
      `[FlwBillsConfig] CRITICAL: ${PRODUCT_MAP_KEY} is not valid JSON — ` +
        `Flutterwave bill delivery is DISABLED until fixed. ${err?.message}`,
    );
    return {};
  }
}

export async function setProductMap(map: ProductMap): Promise<void> {
  const value = JSON.stringify(map ?? {});
  JSON.parse(value); // defensive round-trip check
  await db
    .insert(bankControls)
    .values({ key: PRODUCT_MAP_KEY, value })
    .onConflictDoUpdate({ target: bankControls.key, set: { value, updatedAt: new Date() } });
}

/**
 * Standard Flutterwave Nigeria AIRTIME codes — fixed per network, so airtime needs NO admin setup.
 *
 * Airtime is not a catalogue product: the customer types an amount and the network is the only
 * variable, and Flutterwave's biller/item codes for the four Nigerian networks never change. So
 * these are built in rather than something an operator has to map — verified against Flutterwave's
 * own `/v3/bill-categories`. Keyed by UPPERCASE network so the lookup is case-insensitive
 * ("MTN", "Glo", "9mobile" from the client all resolve). The stored product map still WINS if an
 * operator has set an override.
 */
export const DEFAULT_AIRTIME_CODES: Record<string, string> = {
  MTN: "BIL099:AT099",
  GLO: "BIL102:AT102",
  AIRTEL: "BIL100:AT100",
  "9MOBILE": "BIL103:AT103",
};

/** Resolve a PulsePay product key to a Flutterwave `{billerCode, itemCode}`. */
async function resolveBillerItem(
  kind: BillKind,
  productKey: string,
): Promise<{ billerCode: string; itemCode: string } | null> {
  const map = await getProductMap();
  let raw = map[kind]?.[productKey];
  /*
   * Airtime falls back to the built-in per-network codes, so a customer can buy airtime with no
   * catalogue setup at all — which is the point: airtime has no per-product setting to make. An
   * operator override in the stored map (checked first) still wins.
   */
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

// ── Transaction state helpers (identical semantics to psb-bills.ts) ───────────

async function markTx(txId: number, status: string, providerRef?: string) {
  const set: Record<string, any> = { status };
  // Shared generic provider-reference column on the ledger.
  if (providerRef) {
    set.gatewayTransactionReference = providerRef;
    // Claim the row, so each reconciler can scope itself to its own vends. See the sweep above.
    set.billProvider = "flutterwave";
  }
  await db.update(transactions).set(set).where(eq(transactions.id, txId));
}

/**
 * Exactly-once refund keyed on REFUND-<txId>. Returns true if a credit was made.
 * Atomicity is DB-enforced by the partial unique index on the refund reference.
 */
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
    // Deep classification — see refundGuard.ts. The old shallow check could not match a
    // Drizzle-wrapped error, so a correctly prevented double refund threw instead of returning.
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
      /* keep polling — a transport error here is not a failure verdict */
    }
  }
  return "PENDING";
}

// ── Orchestration: validate → vend → requery → auto-refund ───────────────────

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
  /** Expected provider cost. See the canonical copy in psb-bills.ts. */
  providerCost?: number;
  emailAddress?: string;
  phoneNumber?: string;
  /** Who is paying. Kept identical to the canonical copy in psb-bills.ts, which documents it. */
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

  /**
   * Refund, and record Flutterwave's verdict on the row.
   *
   * `message` is the customer's sentence, `evidence` is Flutterwave's. Kept apart because
   * `provider_status` is the column somebody reconciling against Flutterwave's dashboard matches
   * on, and an apology is not a verdict. See bills/outcomeRecord.ts.
   */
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
    // Electricity / cable: validate the meter or smartcard first. A validation
    // failure is a CONFIRMED pre-vend failure, so refunding is safe here.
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

    // PENDING → poll to a terminal state.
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
    // Still unresolved — DO NOT refund. Persist for reconciliation.
    await markTx(opts.transactionId, "processing", reference);
    return { status: "pending", providerRef: reference };
  } catch (err: any) {
    /*
     * A DEFINITIVE rejection — Flutterwave answered with a 4xx error, so it received the request and
     * refused it and NO vend happened. The commonest here is "Please enable IP Whitelisting", but
     * also a bad amount or an unknown item. Refund immediately rather than parking it as `processing`
     * for a reconciler that will only ever get the same 4xx and leave the money stranded — which is
     * exactly the stuck-pending a customer reported. The customer sees calm, provider-neutral copy;
     * the real reason is kept on the row for support.
     */
    if (!isIndeterminateFlwError(err)) {
      return doRefund(
        "This payment could not be completed. Your wallet has been refunded.",
        `vend rejected (HTTP ${err?.httpStatus ?? "?"})` + (err?.message ? ` — ${err.message}` : ""),
      );
    }
    // INDETERMINATE (network/timeout/5xx): the vend may have been accepted, so it is NEVER refunded
    // here. Requery by our own reference, and if still unknown persist for the reconciler.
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

// ── Admin catalog browsing ───────────────────────────────────────────────────

/** Bill categories straight from Flutterwave, for admin product mapping. */
export function getBillerCategories() {
  return getBillCategories();
}

/** Convenience: the documented electricity biller codes. */
export function getElectricityBillers() {
  return FLW_ELECTRICITY_BILLERS;
}

// ── Reconciliation worker ────────────────────────────────────────────────────

const BILL_TYPES: BillKind[] = ["airtime", "data", "electricity", "cable"];

/**
 * Finalize durably-persisted `processing` bills. A `processing` row means the
 * vend WAS accepted, so we requery until terminal — rows are never aged out,
 * which would strand funds.
 */
export async function reconcilePendingBills(): Promise<void> {
  if (!flutterwaveEnabled) return;

  const now = Date.now();
  const olderThan = new Date(now - 3 * 60 * 1000); // let the inline flow settle

  const stale = await db
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.status, "processing"),
        inArray(transactions.type, BILL_TYPES as unknown as string[]),
        lt(transactions.createdAt, olderThan),
        /*
         * Own rows plus legacy NULLs — same reasoning as the 9PSB sweep. NULL stays included so
         * pending bills written before `bill_provider` existed keep being reconciled; rows another
         * provider has claimed are excluded, which matters now that VTpass references cannot be
         * rebuilt from the row and so must never be interpreted by this reconciler.
         *
         * The reference-prefix filter below still applies and is left in place: it is a second,
         * independent check that a row really is this provider's, and belt-and-braces on a refund
         * path is worth keeping.
         */
        or(isNull(transactions.billProvider), eq(transactions.billProvider, "flutterwave")),
      ),
    );
  if (!stale.length) return;

  // Only claim rows whose reference belongs to THIS provider — 9PSB's
  // reconciler owns its own namespace.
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
          /*
           * This path recorded NOTHING before — a bare `markTx(tx.id, "refunded")`. Unlike the
           * 9PSB and VTpass reconcilers it had no bookkeeping write either, so a bill refunded by
           * this sweep left a row with `provider_status` and `reconciliation_note` both null: the
           * exact shape of the record that could not answer why two DStv payments failed.
           *
           * It also gains the conditional claim the other two reconcilers already had. The money
           * was never at risk — `refundOnce` is guarded by the `uniq_bill_refund_ref` index — but
           * two concurrent passes could both mark the row and log a refund, and only one of them
           * was telling the truth.
           */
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
      // Still pending — leave it for the next tick.
    } catch (err: any) {
      console.error(`[FlwBillRecon] tx ${tx.id} check failed: ${err?.message}`);
    }
  }
}
