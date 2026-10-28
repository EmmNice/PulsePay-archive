import { paymentConfig } from "../payment/config/PaymentConfig";
import { logSecurityEvent } from "../securityTelemetry";
import { getOrder, isSuregiftsTimeout } from "../suregifts";
import { PULSEGIFTS_NAME } from "./brand";
import { applyVoucherVerdict, markVoucherTxException } from "./settle";
import { refreshVoucherBalancesFromEvents } from "./webhookRoute";
import { bumpVoucherRequery, pendingVoucherOrdersForSweep, voucherTableReady } from "./store";
import { scheduleJob } from "../cron-utils";

const MIN_AGE_MS = 2 * 60_000;

const BATCH = 25;

const ESCALATE_AFTER_MS = 6 * 60 * 60_000;
const ESCALATE_AFTER_ATTEMPTS = 10;

export async function reconcilePendingVouchers(): Promise<void> {
  if (!paymentConfig.suregifts.enabled) return;
  if (!(await voucherTableReady())) return;

  const now = Date.now();
  const rows = await pendingVoucherOrdersForSweep({
    olderThan: new Date(now - MIN_AGE_MS),
    limit: BATCH,
  });
  if (!rows.length) return;

  console.log(`[VoucherRecon] examining ${rows.length} pending order(s)`);

  for (const row of rows) {
    const ageMs = row.createdAt ? now - new Date(row.createdAt).getTime() : 0;

    try {
      const classification = await getOrder(row.providerReference);

      const settlement = await applyVoucherVerdict({
        classification,
        orderId: row.orderId,
        transactionId: row.transactionId,
        userId: row.userId,
        walletId: row.fromWalletId,
        amountPaid: Number.parseFloat(row.amountPaid),
        source: "sweep",
      });

      console.log(
        `[VoucherRecon] order ${row.orderId} (tx ${row.transactionId}) → ${settlement.outcome}`,
      );

      if (settlement.outcome === "pending" || settlement.outcome === "held") {
        await escalateIfStuck(row, ageMs, classification.reason);
      }
    } catch (err: any) {
      const label = isSuregiftsTimeout(err) ? "timed out" : `failed: ${String(err?.message ?? err)}`;
      console.warn(`[VoucherRecon] requery of order ${row.orderId} ${label}`);
      await bumpVoucherRequery({ orderId: row.orderId }).catch(() => {});
      await escalateIfStuck(row, ageMs, `Requery ${label}`).catch(() => {});
    }
  }
}

async function escalateIfStuck(
  row: { orderId: number; transactionId: number; userId: string; requeryCount: number; reconciliationStatus: string | null },
  ageMs: number,
  reason: string,
): Promise<void> {
  const stuck = ageMs >= ESCALATE_AFTER_MS || row.requeryCount + 1 >= ESCALATE_AFTER_ATTEMPTS;
  if (!stuck) return;
  if (row.reconciliationStatus === "EXCEPTION") return;

  const note =
    `${PULSEGIFTS_NAME} order ${row.orderId} is still unresolved after ` +
    `${Math.round(ageMs / 60_000)} minutes and ${row.requeryCount + 1} requeries. The customer has ` +
    `been debited and holds no voucher. NOT refunded automatically: the order may be a real voucher, ` +
    `and refunding one that exists loses both the money and the gift card. Look the reference up at ` +
    `the provider and decide. Last verdict: ${reason}`;

  await markVoucherTxException(row.transactionId, note);
  void logSecurityEvent("voucher_order_unresolved", {
    severity: "high",
    userId: row.userId,
    details: note,
  }).catch(() => {});
}

export function startVoucherReconciliation(): void {
  // Both halves always run; the pass is reported as failed if either one failed.
  const pass = async () => {
    const results = await Promise.allSettled([reconcilePendingVouchers(), refreshVoucherBalancesFromEvents()]);
    const failures = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    for (const e of failures) console.error("[VoucherRecon] pass failed:", e?.message ?? e);
    if (failures.length) throw failures[0];
  };
  scheduleJob(
    { name: "voucher-reconcile", intervalMs: 10 * 60_000, bootDelayMs: 35_000, jitterMs: 15_000, timeoutMs: 8 * 60_000, critical: true },
    pass,
  );
}
