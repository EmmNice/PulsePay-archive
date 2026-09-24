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
  purchasedTokenOf,
  requery,
  vtpassCodeOf,
  vtpassConfigured,
  vtpassRequestId,
  vtpassSandboxMode,
  type VtpassBillKind,
  type VtpassReply,
} from "./vtpass.js";
import {
  coversCost,
  priceMatches,
  resolveVtpassPackage,
  serviceIdFor,
  vtpassPriceToleranceNgn,
} from "./billers/vtpassCatalogue.js";
import { isVtpassOnlyNetwork } from "./billers/vtpassDataPlans.js";
import { stripVtpassPlanTag } from "./billers/vtpassPlanTag.js";
import { RECONCILIATION_REQUIRED } from "./migrate_reconciliation.js";
import { describeBackoff, isRequeryDue } from "./bills/requeryBackoff.js";
import { claimBillRefund, markBillRefunded } from "./bills/outcomeRecord.js";

export const VTPASS_PROVIDER = "vtpass";

const PRODUCT_MAP_KEY = "bills_product_map_vtpass";

export type BillKind = "airtime" | "data" | "electricity" | "cable";

const SERVED_KINDS: readonly BillKind[] = ["airtime", "data", "electricity", "cable"];

const CATALOGUE_KINDS: readonly BillKind[] = ["electricity", "cable"];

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

export const billProviderEnabled = () => vtpassConfigured();

export type VtpassProductMap = {
  airtime?: Record<string, string>;
  data?: Record<string, string>;
  cable?: Record<string, string>;
  electricity?: Record<string, string>;
};

const DEFAULT_AIRTIME_SERVICE_IDS: Readonly<Record<string, string>> = {
  mtn: "mtn",
  airtel: "airtel",
  glo: "glo",
  "9mobile": "etisalat",
  "9 mobile": "etisalat",
  etisalat: "etisalat",
};

const normaliseKey = (s: string) => s.trim().toLowerCase();

function electricityServiceIdOverride(
  map: VtpassProductMap,
  productKey: string,
): string | null {
  const table = map.electricity;
  if (!table) return null;

  const full = normaliseKey(productKey);
  const billerHalf = normaliseKey(String(productKey ?? "").split(":")[0] ?? "");

  for (const [rawKey, rawValue] of Object.entries(table)) {
    const key = normaliseKey(rawKey);
    if (key !== full && key !== billerHalf) continue;
    const value = String(rawValue ?? "").trim();
    if (value) return value;
  }
  return null;
}

async function readProductMap(): Promise<{ map: VtpassProductMap; readable: boolean }> {
  const [row] = await db
    .select({ value: bankControls.value })
    .from(bankControls)
    .where(eq(bankControls.key, PRODUCT_MAP_KEY));
  if (!row?.value) return { map: {}, readable: true };
  try {
    return { map: JSON.parse(row.value) as VtpassProductMap, readable: true };
  } catch (err: any) {
    console.error(
      `[VtpassBillsConfig] CRITICAL: ${PRODUCT_MAP_KEY} is not valid JSON — VTpass bill delivery ` +
        `is DISABLED until fixed. ${err?.message}`,
    );
    return { map: {}, readable: false };
  }
}

export async function getProductMap(): Promise<VtpassProductMap> {
  return (await readProductMap()).map;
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
  subscriptionType?: "change" | "renew";
  catalogueAmount?: number;
}

export function buildPayInput(
  kind: VtpassBillKind | BillKind,
  requestId: string,
  product: ResolvedProduct,
  opts: Pick<DeliverBillOpts, "customerId" | "amount" | "phoneNumber">,
): Parameters<typeof pay>[0] {
  const phone = opts.phoneNumber?.trim() || opts.customerId;
  const base = { requestId, serviceID: product.serviceID, phone };

  switch (kind) {
    case "airtime":
      return { ...base, amount: opts.amount };

    case "data":
      return { ...base, billersCode: opts.customerId, variationCode: product.variationCode };

    case "electricity":
      return {
        ...base,
        billersCode: opts.customerId,
        variationCode: product.variationCode ?? "prepaid",
        amount: opts.amount,
      };

    case "cable":
      return product.subscriptionType === "renew"
        ? {
            ...base,
            billersCode: opts.customerId,
            subscriptionType: "renew",
            amount: opts.amount,
          }
        : {
            ...base,
            billersCode: opts.customerId,
            variationCode: product.variationCode,
            subscriptionType: "change",
          };

    default:
      return { ...base, amount: opts.amount };
  }
}

export function resolveProduct(
  kind: VtpassBillKind,
  productKey: string,
  map: VtpassProductMap,
  mapReadable = true,
): ResolvedProduct | null {
  if (kind === "airtime") {
    const key = normaliseKey(productKey);
    const mapped = map.airtime?.[key] ?? map.airtime?.[productKey];
    const serviceID = (mapped ?? DEFAULT_AIRTIME_SERVICE_IDS[key])?.trim();
    return serviceID ? { serviceID } : null;
  }

  const raw = map.data?.[productKey] ?? map.data?.[normaliseKey(productKey)];
  if (!raw || !String(raw).trim()) {
    const [networkHalf, ...variationParts] = productKey.split(":");
    const derivedVariation = variationParts.join(":").trim();
    if (!mapReadable) {
      return null;
    }
    const tagged = stripVtpassPlanTag(derivedVariation);
    if (networkHalf && tagged) {
      const taggedService = serviceIdFor("data", networkHalf);
      if (taggedService) return { serviceID: taggedService, variationCode: tagged };
      console.error(
        `[VtpassBills] data product "${productKey}" is VTpass-tagged but "${networkHalf}" maps to no ` +
          `VTpass service — treating as unmapped rather than vending a guess.`,
      );
      return null;
    }
    if (networkHalf && derivedVariation && isVtpassOnlyNetwork(networkHalf)) {
      const derivedService = serviceIdFor("data", networkHalf);
      if (derivedService) return { serviceID: derivedService, variationCode: derivedVariation };
    }
    return null;
  }
  const [serviceID, ...rest] = String(raw).trim().split(":");
  const variationCode = rest.join(":").trim();
  if (!serviceID?.trim() || !variationCode) {
    console.error(
      `[VtpassBills] data product "${productKey}" maps to "${raw}", which is not ` +
        `"serviceID:variation_code" — treating as unmapped.`,
    );
    return null;
  }
  return { serviceID: serviceID.trim(), variationCode };
}

async function resolveProductForKind(
  kind: VtpassBillKind,
  opts: DeliverBillOpts,
): Promise<ResolvedProduct | null> {
  const { map, readable } = await readProductMap();
  if (!readable) return null;

  if (!CATALOGUE_KINDS.includes(kind as BillKind)) {
    return resolveProduct(kind, opts.productKey, map, readable);
  }

  const catalogueKind = kind as "electricity" | "cable";

  const overrideServiceId =
    catalogueKind === "electricity" ? electricityServiceIdOverride(map, opts.productKey) : null;

  const serviceID = overrideServiceId ?? serviceIdFor(catalogueKind, opts.productKey);
  if (!serviceID) return null;

  if (catalogueKind === "electricity") {
    const meterType = String(opts.productKey).split(":")[1]?.trim().toLowerCase();
    return {
      serviceID,
      variationCode: meterType === "postpaid" ? "postpaid" : "prepaid",
    };
  }

  const legacyMapped = map.cable?.[opts.productKey] ?? map.cable?.[opts.productKey.toLowerCase()];
  const curatedCode = (() => {
    const raw = (opts.itemId ?? "").trim();
    if (!raw) return legacyMapped;
    if (raw.includes(":")) return raw;
    const svc = serviceIdFor("cable", opts.productKey);
    return svc ? `${svc}:${raw}` : legacyMapped;
  })();

  if (!curatedCode) {
    console.error(
      `[VtpassBills] cable ${opts.productKey} (tx ${opts.transactionId}) has no mapped VTpass ` +
        `variation code. A bouquet is never inferred from the amount charged — that is PulsePay's ` +
        `retail price, not VTpass's. Map this package in the bill catalogue. Reporting unconfigured; ` +
        `nothing was sent.`,
    );
    return null;
  }

  const pkg = await resolveVtpassPackage({
    kind: "cable",
    productKey: opts.productKey,
    amount: opts.amount,
    mappedValue: curatedCode,
  });
  if (!pkg) return null;

  {
    if (!pkg.priceKnown) {
      console.error(
        `[VtpassBills] cable ${opts.productKey} (tx ${opts.transactionId}): mapped variation ` +
          `"${pkg.variationCode}" is not in VTpass's catalogue, so its cost cannot be established. ` +
          `Refusing rather than vending blind — nothing was sent.`,
      );
      return null;
    }

    if (!coversCost(opts.amount, pkg.amount)) {
      console.error(
        `[VtpassBills] BELOW COST for ${opts.productKey} (tx ${opts.transactionId}): customer was ` +
          `debited ₦${opts.amount} but VTpass charges ₦${pkg.amount} for "${pkg.name}" ` +
          `(${pkg.variationCode}). Refusing — vending would cost PulsePay more than it collected. ` +
          `Reconcile the catalogue prices or map this product to a package we can cover.`,
      );
      return null;
    }
    if (opts.amount - pkg.amount > vtpassPriceToleranceNgn()) {
      console.warn(
        `[VtpassBills] PRICE GAP for ${opts.productKey} (tx ${opts.transactionId}): collected ` +
          `₦${opts.amount}, VTpass cost ₦${pkg.amount} — vending the mapped bouquet ` +
          `"${pkg.name}". Margin ₦${(opts.amount - pkg.amount).toFixed(2)} is recorded against ` +
          `this transaction. The customer paid the primary provider's price for this package.`,
      );
    }
  }

  return {
    serviceID: pkg.serviceID,
    variationCode: pkg.variationCode,
    subscriptionType: "change",
    catalogueAmount: pkg.amount,
  };
}

async function markTx(txId: number, status: string): Promise<void> {
  await db.update(transactions).set({ status }).where(eq(transactions.id, txId));
}

async function refundOnce(txId: number, walletId: number, amount: number, note: string): Promise<boolean> {
  const refundRef = `REFUND-${txId}`;
  try {
    await storage.creditWallet(walletId, amount, note, "bill_refund", { gatewayReference: refundRef });
    return true;
  } catch (err: any) {
    if (isDuplicateRefund(err)) return false;
    throw err;
  }
}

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
    customerPaid: opts.refundAmount,
    rate: cost.rate,
  });
}

export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  if (!vtpassConfigured()) return { status: "unconfigured" };
  if (!SERVED_KINDS.includes(opts.kind)) {
    return { status: "unconfigured" };
  }
  const kind = opts.kind as VtpassBillKind;

  const product = await resolveProductForKind(kind, opts);
  if (!product) {
    console.log(
      `[VtpassBills] ${kind}/${opts.productKey} is not mapped or not priceable for VTpass ` +
        `(tx ${opts.transactionId}) — leaving it to the next provider.`,
    );
    return { status: "unconfigured" };
  }

  const requestId = vtpassRequestId(kind, opts.transactionId);

  const doRefund = async (message: string, evidence: string): Promise<DeliverBillResult> => {
    await markBillRefunded({
      transactionId: opts.transactionId,
      provider: VTPASS_PROVIDER,
      evidence,
      note:
        `VTpass declined ${opts.kind}/${opts.productKey} (${evidence}). ` +
        `Wallet refunded in full.`,
    });
    await refundOnce(opts.transactionId, opts.walletId, opts.refundAmount, opts.refundNote);
    return { status: "refunded", message };
  };

  const claim = await claimVend(opts.transactionId, requestId);
  if (!claim.claimed) {
    if (claim.heldBy === VTPASS_PROVIDER && isVtpassRequestId(claim.existingRef)) {
      console.warn(
        `[VtpassBills] tx ${opts.transactionId} already has VTpass attempt ${claim.existingRef} ` +
          `— requerying instead of paying again.`,
      );
      return resolveExisting(opts, claim.existingRef!, doRefund);
    }
    console.error(
      `[VtpassBills] CRITICAL: tx ${opts.transactionId} is held by "${claim.heldBy}" ` +
        `(ref ${claim.existingRef ?? "none"}) — VTpass will not touch it.`,
    );
    return { status: "pending", providerRef: claim.existingRef ?? undefined };
  }

  let reply: VtpassReply;
  try {
    reply = await pay(buildPayInput(kind, requestId, product, opts));
  } catch (err: any) {
    console.warn(
      `[VtpassBills] ${kind} ${requestId} unconfirmed ` +
        `(${isVtpassTimeout(err) ? "timeout" : String(err?.message ?? err)}) — parking as processing.`,
    );
    await markTx(opts.transactionId, "processing");
    return { status: "pending", providerRef: requestId };
  }

  switch (reply.verdict) {
    case "DELIVERED": {
      await markTx(opts.transactionId, "completed");
      await captureCost(opts, reply);
      const token = purchasedTokenOf(reply.envelope);
      if (token) console.log(`[VtpassBills] ${kind} ${requestId} returned a token for the customer`);
      return { status: "delivered", providerRef: requestId, ...(token ? { token } : {}) };
    }

    case "FAILED":
      console.warn(
        `[VtpassBills] ${kind} ${requestId} declined by VTpass (${reply.reason}) — refunding.`,
      );
      return doRefund(
        reply.reason.includes("code 013")
          ? "That amount is below the minimum for this product."
          : reply.reason.includes("code 017")
            ? "That amount is above the maximum for this product."
            : "We could not complete this top-up. Your wallet has been refunded.",
        reply.reason,
      );

    case "NO_ATTEMPT":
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
      console.log(
        `[VtpassBills] ${kind} ${requestId} indeterminate (${reply.reason}) — processing, reconciler owns it.`,
      );
      await markTx(opts.transactionId, "processing");
      return { status: "pending", providerRef: requestId };
  }
}

async function resolveExisting(
  opts: DeliverBillOpts,
  existingRef: string,
  doRefund: (message: string, evidence: string) => Promise<DeliverBillResult>,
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
    return doRefund(
      "We could not complete this top-up. Your wallet has been refunded.",
      `requery of existing attempt ${existingRef} returned FAILED: ${reply.reason}`,
    );
  }
  await markTx(opts.transactionId, "processing");
  return { status: "pending", providerRef: existingRef };
}

const SANDBOX_TERMINAL_MS = Number.parseInt(process.env.VTPASS_SANDBOX_STUCK_MS ?? "1800000", 10);
const PRODUCTION_ESCALATE_MS = 24 * 60 * 60 * 1000;

export type SettleOutcome =
  | "completed"
  | "refunded"
  | "unresolved"
  | "no_reference"
  | "not_pending"
  | "not_ours";

export async function settleVend(
  tx: {
    id: number;
    type: string;
    amount: unknown;
    status: string | null;
    fromWalletId: number | null;
    billProvider: string | null;
    gatewayTransactionReference: string | null;
    createdAt: Date | string | null;
  },
  opts: { allowTerminalResolution?: boolean; source: string },
): Promise<SettleOutcome> {
  const tag = `[VtpassSettle:${opts.source}]`;

  if (tx.billProvider !== VTPASS_PROVIDER) {
    console.warn(`${tag} tx ${tx.id} is not a VTpass vend (bill_provider=${tx.billProvider ?? "null"}) — ignoring.`);
    return "not_ours";
  }
  if (tx.status !== "processing") {
    return "not_pending";
  }

  const ref = tx.gatewayTransactionReference;
  if (!isVtpassRequestId(ref)) {
    console.error(
      `${tag} CRITICAL: tx ${tx.id} is marked VTpass but its reference ("${ref ?? "none"}") is not ` +
        `a VTpass request id — cannot requery. Needs manual review.`,
    );
    return "no_reference";
  }

  const reply = await requery(ref!);

  await db
    .update(transactions)
    .set({
      lastRequeryAt: new Date(),
      requeryAttempts: sql`${transactions.requeryAttempts} + 1`,
      providerStatus: reply.reason,
    })
    .where(eq(transactions.id, tx.id))
    .catch((err: any) =>
      console.warn(`${tag} could not record requery for tx ${tx.id}: ${err?.message}`),
    );

  if (reply.verdict === "DELIVERED") {
    await db
      .update(transactions)
      .set({ status: "completed" })
      .where(and(eq(transactions.id, tx.id), eq(transactions.status, "processing")));
    if (reply.cost) {
      await recordProviderCost({
        provider: VTPASS_PROVIDER,
        kind: tx.type,
        transactionId: tx.id,
        faceValue: reply.cost.faceValue,
        commission: reply.cost.commission,
        totalCharged: reply.cost.totalCharged,
        customerPaid: Number(tx.amount),
        rate: reply.cost.rate,
      });
    }
    console.log(`${tag} tx ${tx.id} confirmed DELIVERED → completed`);
    return "completed";
  }

  if (reply.verdict === "FAILED") {
    const claimed = await claimBillRefund({
      transactionId: tx.id,
      provider: VTPASS_PROVIDER,
      evidence: reply.reason,
      note:
        `VTpass reported FAILED on requery of ${tx.type} #${tx.id} (${reply.reason}). ` +
        `Wallet refunded in full by the ${opts.source}.`,
    });
    if (claimed && tx.fromWalletId) {
      const did = await refundOnce(
        tx.id,
        tx.fromWalletId,
        Number(tx.amount),
        `Auto-refund: ${tx.type} #${tx.id} failed at provider`,
      );
      console.log(`${tag} tx ${tx.id} FAILED → refunded=${did}`);
    }
    return claimed ? "refunded" : "not_pending";
  }

  if (!opts.allowTerminalResolution) {
    console.log(`${tag} tx ${tx.id} still unresolved (${reply.reason}) — leaving it to the sweep.`);
    return "unresolved";
  }

  const terminalAfterMs = vtpassSandboxMode() ? SANDBOX_TERMINAL_MS : PRODUCTION_ESCALATE_MS;
  const escalateBefore = new Date(Date.now() - terminalAfterMs);
  if (!tx.createdAt || new Date(tx.createdAt) >= escalateBefore) return "unresolved";

  const claimed = await db
    .update(transactions)
    .set({
      reconciliationStatus: RECONCILIATION_REQUIRED,
      providerStatus: reply.reason,
      reconciliationNote:
        `VTpass gave no definitive verdict within ${Math.round(terminalAfterMs / 60000)}m ` +
        `(${reply.reason}). The vend may have been delivered — confirm with VTpass before refunding.`,
    })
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
      `${tag} RECONCILIATION REQUIRED: tx ${tx.id} (${tx.type}) unresolved after ` +
        `${Math.round(terminalAfterMs / 60000)}m — VTpass says ${reply.reason}. ` +
        `NOT refunded: no definitive failure, so the vend may have landed.`,
    );
  }
  return "unresolved";
}

export async function settleByReference(
  reference: string,
  source: string,
): Promise<{ outcome: SettleOutcome; transactionId: number | null }> {
  if (!isVtpassRequestId(reference)) return { outcome: "not_ours", transactionId: null };
  const [tx] = await db
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.gatewayTransactionReference, reference),
        eq(transactions.billProvider, VTPASS_PROVIDER),
      ),
    )
    .limit(1);
  if (!tx) return { outcome: "not_ours", transactionId: null };
  return { outcome: await settleVend(tx, { source }), transactionId: tx.id };
}

export async function reconcilePendingBills(): Promise<void> {
  if (!vtpassConfigured()) return;

  const now = Date.now();
  const sandbox = vtpassSandboxMode();
  const terminalAfterMs = sandbox ? SANDBOX_TERMINAL_MS : PRODUCTION_ESCALATE_MS;
  const escalateBefore = new Date(now - terminalAfterMs);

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
  if (stale.length) {
    console.log(`[VtpassBillRecon] Checking ${stale.length} pending VTpass bill transaction(s)`);
  }

  for (const tx of stale) {
    if (!isRequeryDue(tx)) {
      console.log(`[VtpassBillRecon] tx ${tx.id} not due yet — ${describeBackoff(tx)}`);
      continue;
    }
    try {
      await settleVend(tx, { allowTerminalResolution: true, source: "reconciler" });
    } catch (err: any) {
      console.error(`[VtpassBillRecon] Error reconciling tx ${tx.id}: ${err?.message}`);
    }
  }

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
