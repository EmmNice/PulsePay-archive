/**
 * Monnify Bills Payment (VAS) — airtime, data, electricity, cable TV.
 *
 * Built on the payment-abstraction principle: the route handlers call the
 * generic `deliverBill()` orchestrator, which delegates to whichever provider
 * is active (currently Monnify). Adding another VTU provider later means
 * implementing the same client shape and switching it in here.
 *
 * Money safety (see .agents/memory/monnify-bills-api.md for the API contract):
 *  - The caller ALWAYS debits the wallet first, then calls deliverBill().
 *  - On a CONFIRMED provider failure, deliverBill() atomically refunds the
 *    wallet and marks the debit transaction `refunded`.
 *  - On an UNCERTAIN outcome (vend accepted but not yet terminal, or a network
 *    error where requery cannot confirm) it NEVER refunds — it marks the debit
 *    transaction `processing` (durably persisted) so the reconciliation worker
 *    can finalize it later. We can never both deliver AND refund the same tx.
 *  - Every refund credit carries a deterministic reference `REFUND-<txId>`,
 *    so refunds are idempotent (exactly-once) across the inline path and the
 *    async reconciliation worker.
 */
import { db } from "./db";
import { bankControls, transactions } from "@shared/schema";
import { eq, and, inArray, lt, sql } from "drizzle-orm";
import { storage } from "./storage";
import { monnifyRequest, monnifyEnabled } from "./monnify";

const BILLS_BASE = "/api/v1/vas/bills-payment";
const PRODUCT_MAP_KEY = "bills_product_map";

export type BillKind = "airtime" | "data" | "electricity" | "cable";

const KIND_PREFIX: Record<BillKind, string> = {
  airtime: "AIR",
  data: "DATA",
  electricity: "ELEC",
  cable: "CABLE",
};

/** Deterministic, unique-per-transaction reference used as the Monnify vend
 *  reference / idempotency key AND recomputed by the reconciliation worker. */
export function billReference(kind: BillKind, txId: number): string {
  return `PP-${KIND_PREFIX[kind]}-${txId}`;
}

// ── Raw client (thin wrappers over the Monnify VAS endpoints) ─────────────────

export function getBillerCategories() {
  return monnifyRequest("GET", `${BILLS_BASE}/biller-categories`);
}

export function listBillers(categoryCode?: string) {
  const qs = categoryCode ? `?categoryCode=${encodeURIComponent(categoryCode)}` : "";
  return monnifyRequest("GET", `${BILLS_BASE}/billers${qs}`);
}

export function getBillerProducts(billerCode: string) {
  return monnifyRequest("GET", `${BILLS_BASE}/biller-products?biller_code=${encodeURIComponent(billerCode)}`);
}

export function validateCustomer(productCode: string, customerId: string) {
  return monnifyRequest("POST", `${BILLS_BASE}/validate-customer`, { productCode, customerId });
}

interface VendPayload {
  productCode: string;
  customerId: string;
  amount: number;
  reference: string;
  validationReference?: string;
  emailAddress?: string;
  phoneNumber?: string;
}
export function vend(p: VendPayload) {
  const body: Record<string, any> = {
    productCode: p.productCode,
    customerId: p.customerId,
    amount: p.amount,
    reference: p.reference,
  };
  if (p.validationReference) body.validationReference = p.validationReference;
  if (p.emailAddress) body.emailAddress = p.emailAddress;
  if (p.phoneNumber) body.phoneNumber = p.phoneNumber;
  // reference doubles as our idempotency key — Monnify de-dupes vends by it.
  return monnifyRequest("POST", `${BILLS_BASE}/vend`, body, { idempotencyKey: p.reference });
}

export function requery(reference: string) {
  return monnifyRequest("GET", `${BILLS_BASE}/requery?reference=${encodeURIComponent(reference)}`);
}

/** Single requery call, normalized to a terminal-or-unknown status. */
async function requeryStatus(reference: string): Promise<"SUCCESS" | "FAILED" | "IN_PROGRESS" | "UNKNOWN"> {
  try {
    const r: any = await requery(reference);
    const s = String(r?.vendStatus || "").toUpperCase();
    if (s === "SUCCESS" || s === "FAILED" || s === "IN_PROGRESS") return s;
    return "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

// ── Product-code mapping (admin-configurable, stored in bank_controls) ─────────
//
// Monnify uses its own dynamic product codes (e.g. airtime "11", biller "AIRTEL")
// which differ per environment. Admins discover them via GET /api/admin/bills/catalog
// and save a mapping like:
//   { "airtime": { "MTN": "11", ... },
//     "data":    { "MTN:plan_1gb": "245", ... },
//     "electricity": { "ikeja-electric:prepaid": "...", ... },
//     "cable":   { "DSTV:Compact": "...", ... } }

export type ProductMap = Partial<Record<BillKind, Record<string, string>>>;

export async function getProductMap(): Promise<ProductMap> {
  const [row] = await db.select({ value: bankControls.value }).from(bankControls).where(eq(bankControls.key, PRODUCT_MAP_KEY));
  if (!row?.value) return {};
  try {
    return JSON.parse(row.value) as ProductMap;
  } catch (err: any) {
    // Corrupt config must be LOUD — otherwise live vending silently stops while
    // wallets keep getting debited into the manual/pending path.
    console.error(`[BillsConfig] CRITICAL: bills_product_map is not valid JSON — bill delivery is DISABLED until fixed. ${err?.message}`);
    return {};
  }
}

export async function setProductMap(map: ProductMap): Promise<void> {
  const value = JSON.stringify(map ?? {});
  // Reject anything that would not round-trip (defensive; body is already an object).
  JSON.parse(value);
  await db.insert(bankControls).values({ key: PRODUCT_MAP_KEY, value })
    .onConflictDoUpdate({ target: bankControls.key, set: { value, updatedAt: new Date() } });
}

export async function resolveProductCode(kind: BillKind, productKey: string): Promise<string | null> {
  const map = await getProductMap();
  const code = map[kind]?.[productKey];
  return code && String(code).trim() ? String(code).trim() : null;
}

// ── Transaction state helpers ─────────────────────────────────────────────────

async function markTx(txId: number, status: string, providerRef?: string) {
  const set: Record<string, any> = { status };
  if (providerRef) set.monnifyTransactionReference = providerRef;
  await db.update(transactions).set(set).where(eq(transactions.id, txId));
}

/**
 * Exactly-once refund keyed on REFUND-<txId>. Returns true if a credit was made.
 * Atomicity is DB-enforced: creditWallet inserts the credit row (with the REFUND
 * reference) inside one transaction, and a partial UNIQUE INDEX
 * (uniq_bill_refund_ref) makes any second insert for the same reference raise a
 * unique-violation, rolling back the wallet credit too. So concurrent callers
 * (inline refund, worker tick, self-heal) can never double-credit.
 */
async function refundOnce(txId: number, walletId: number, amount: number, note: string): Promise<boolean> {
  const refundRef = `REFUND-${txId}`;
  try {
    await storage.creditWallet(walletId, amount, note, "bill_refund", { monnifyReference: refundRef });
    return true;
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (err?.code === "23505" || /duplicate key|unique constraint/i.test(msg)) return false; // already refunded
    throw err;
  }
}

// ── Orchestration: validate → vend → requery → auto-refund ────────────────────

export interface DeliverBillOpts {
  kind: BillKind;
  transactionId: number;   // the debit transaction id (drives the deterministic reference)
  productKey: string;      // network / `${disco}:${type}` / `${provider}:${planName}` / `${network}:${planId}`
  customerId: string;      // phone number / meter number / smartcard number
  amount: number;          // vend amount (base bill value, excluding our own fees)
  walletId: number;
  refundAmount: number;    // total debited from the wallet (incl. fees) to reverse on failure
  refundNote: string;
  needsValidation: boolean; // true for electricity/cable (meter/smartcard), false for airtime/data
  emailAddress?: string;
  phoneNumber?: string;
}

export interface DeliverBillResult {
  status: "unconfigured" | "delivered" | "pending" | "refunded";
  providerRef?: string;
  token?: string;
  message?: string;
}

function extractToken(vr: any): string | undefined {
  return vr?.token || vr?.units || vr?.creditToken || undefined;
}

export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  // Provider off or product not mapped → leave existing manual/pending behaviour untouched.
  if (!monnifyEnabled) return { status: "unconfigured" };
  const productCode = await resolveProductCode(opts.kind, opts.productKey);
  if (!productCode) return { status: "unconfigured" };

  const reference = billReference(opts.kind, opts.transactionId);

  const doRefund = async (message: string): Promise<DeliverBillResult> => {
    await markTx(opts.transactionId, "refunded");
    await refundOnce(opts.transactionId, opts.walletId, opts.refundAmount, opts.refundNote);
    return { status: "refunded", message };
  };

  try {
    let validationReference: string | undefined;
    if (opts.needsValidation) {
      const v: any = await validateCustomer(productCode, opts.customerId);
      if (v?.vendInstruction?.requireValidationRef) {
        validationReference = v.vendInstruction.validationReference;
      }
    }

    const vr: any = await vend({
      productCode,
      customerId: opts.customerId,
      amount: opts.amount,
      reference,
      validationReference,
      emailAddress: opts.emailAddress,
      phoneNumber: opts.phoneNumber,
    });

    const status = String(vr?.vendStatus || "").toUpperCase();
    if (status === "SUCCESS") {
      await markTx(opts.transactionId, "completed", vr?.transactionReference || reference);
      return { status: "delivered", providerRef: vr?.transactionReference || reference, token: extractToken(vr) };
    }
    if (status === "FAILED") {
      return doRefund("Bill payment was declined by the provider");
    }

    // IN_PROGRESS (or unknown) → poll to a terminal state.
    const final = await pollRequery(reference);
    if (final === "SUCCESS") {
      await markTx(opts.transactionId, "completed", reference);
      return { status: "delivered", providerRef: reference };
    }
    if (final === "FAILED") return doRefund("Bill payment was declined by the provider");
    // Still unresolved — DO NOT refund (avoid deliver+refund). Persist for reconciliation.
    await markTx(opts.transactionId, "processing", reference);
    return { status: "pending", providerRef: reference };
  } catch (err: any) {
    // vend threw. It may never have reached Monnify (safe to refund) OR it may
    // have been accepted (unsafe to refund). Requery by our own reference to decide.
    const final = await pollRequery(reference, 2, 1500);
    if (final === "SUCCESS") {
      await markTx(opts.transactionId, "completed", reference);
      return { status: "delivered", providerRef: reference };
    }
    if (final === "IN_PROGRESS") {
      await markTx(opts.transactionId, "processing", reference);
      return { status: "pending", providerRef: reference };
    }
    // FAILED or UNKNOWN (requery couldn't find it → vend never landed) → safe to refund.
    return doRefund(err?.message || "Bill payment could not be completed");
  }
}

async function pollRequery(reference: string, attempts = 3, delayMs = 1500): Promise<"SUCCESS" | "FAILED" | "IN_PROGRESS"> {
  for (let i = 0; i < attempts; i++) {
    await new Promise((r) => setTimeout(r, delayMs));
    const s = await requeryStatus(reference);
    if (s === "SUCCESS" || s === "FAILED") return s;
  }
  return "IN_PROGRESS";
}

// ── Reconciliation worker: finalize durably-persisted `processing` bills ───────
//
// Handles the uncertain case where a vend was accepted but never resolved during
// the request. Runs on an interval; exactly-once via refundOnce + status claims.

const BILL_TYPES: BillKind[] = ["airtime", "data", "electricity", "cable"];

export async function reconcilePendingBills(): Promise<void> {
  if (!monnifyEnabled) return;
  const now = Date.now();
  const olderThan = new Date(now - 3 * 60 * 1000);          // give the inline flow 3 min to settle
  const escalateBefore = new Date(now - 24 * 60 * 60 * 1000); // still stuck after 24h → alert ops

  // No upper age bound: a `processing` row means the vend WAS accepted by Monnify
  // (confirmed IN_PROGRESS), so we keep requerying until it reaches a terminal
  // state. Rows are never dropped/aged-out — that would strand funds.
  const stale = await db.select().from(transactions).where(and(
    eq(transactions.status, "processing"),
    inArray(transactions.type, BILL_TYPES as unknown as string[]),
    lt(transactions.createdAt, olderThan),
  ));
  if (!stale.length) return;
  console.log(`[BillRecon] Checking ${stale.length} pending bill transaction(s)`);

  for (const tx of stale) {
    try {
      const kind = tx.type as BillKind;
      const reference = billReference(kind, tx.id);
      const status = await requeryStatus(reference);
      if (status === "SUCCESS") {
        // Claim: only flip if still processing.
        await db.update(transactions).set({ status: "completed" })
          .where(and(eq(transactions.id, tx.id), eq(transactions.status, "processing")));
        console.log(`[BillRecon] Bill tx ${tx.id} confirmed SUCCESS → completed`);
      } else if (status === "FAILED") {
        // Claim atomically so a second tick can't double-process, then refund once.
        const claimed = await db.update(transactions).set({ status: "refunded" })
          .where(and(eq(transactions.id, tx.id), eq(transactions.status, "processing"))).returning({ id: transactions.id });
        if (claimed.length && tx.fromWalletId) {
          const did = await refundOnce(tx.id, tx.fromWalletId, Number(tx.amount), `Auto-refund: ${tx.type} #${tx.id} failed at provider`);
          console.log(`[BillRecon] Bill tx ${tx.id} FAILED → refunded=${did}`);
        }
      } else if (tx.createdAt && new Date(tx.createdAt) < escalateBefore) {
        // Still IN_PROGRESS/UNKNOWN a full day later — surface for manual review.
        console.error(`[BillRecon] ESCALATION: bill tx ${tx.id} (${tx.type}) still unresolved after 24h — provider status ${status}. Needs manual reconciliation.`);
      }
      // IN_PROGRESS / UNKNOWN → leave as processing for a later tick.
    } catch (err: any) {
      console.error(`[BillRecon] Error reconciling bill tx ${tx.id}: ${err?.message}`);
    }
  }

  // Self-heal: any `refunded` bill debit that never got its refund credit (e.g. a
  // crash between the status flip and the credit) gets it completed here. Precise
  // NOT-EXISTS query so we only touch rows that are actually missing their credit.
  try {
    const rows: any = await db.execute(sql`
      SELECT t.id, t.from_wallet_id AS "fromWalletId", t.amount, t.type
      FROM transactions t
      WHERE t.status = 'refunded'
        AND t.type IN ('airtime','data','electricity','cable')
        AND NOT EXISTS (
          SELECT 1 FROM transactions r
          WHERE r.type = 'bill_refund'
            AND r.monnify_transaction_reference = 'REFUND-' || t.id::text
        )
    `);
    const list: any[] = rows?.rows ?? rows ?? [];
    for (const tx of list) {
      if (!tx.fromWalletId) continue;
      const did = await refundOnce(Number(tx.id), Number(tx.fromWalletId), Number(tx.amount), `Auto-refund: ${tx.type} #${tx.id} failed at provider`);
      if (did) console.log(`[BillRecon] Self-healed missing refund credit for bill tx ${tx.id}`);
    }
  } catch (err: any) {
    console.error(`[BillRecon] Self-heal pass error: ${err?.message}`);
  }
}
