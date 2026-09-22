/**
 * The sweep that finishes what a purchase could not.
 *
 * A Download order can be answered `PROCESSING` with no voucher attached, a request can time out, and
 * the provider can return a code we could not classify. In all three cases the customer has been
 * debited and holds nothing, and the request has already returned. This is what resolves them.
 *
 * ## Why this is the guarantee and the webhook is not
 *
 * `ORDER_UPDATED` is faster and nicer, and it can also be lost, delayed past its five retries, or
 * never configured — the webhook secret is optional on purpose. A voucher that is never delivered
 * because a notification went missing is, from the customer's side, indistinguishable from theft. So
 * the sweep runs whether or not webhooks work, and the webhook only makes the common case feel instant.
 *
 * ## How it stays out of the request's way
 *
 * There is no in-process mutex here, matching the bill reconciler. Overlap safety is at the row level:
 *
 *  1. An **age floor** — a row younger than `MIN_AGE_MS` is skipped, so a purchase still inside its own
 *     request is never requeried underneath itself.
 *  2. A **join on `transactions.status = 'processing'`** — a row some other path has already completed or
 *     refunded is not selected at all.
 *  3. A **conditional refund claim** inside `refundVoucherDebit` — `WHERE status = 'processing'` plus the
 *     `REFUND-<txId>` unique index, so a sweep and a webhook racing produce exactly one refund.
 */
import { paymentConfig } from "../payment/config/PaymentConfig";
import { logSecurityEvent } from "../securityTelemetry";
import { getOrder, isSuregiftsTimeout } from "../suregifts";
import { PULSEGIFTS_NAME } from "./brand";
import { applyVoucherVerdict, markVoucherTxException } from "./settle";
import { refreshVoucherBalancesFromEvents } from "./webhookRoute";
import { bumpVoucherRequery, pendingVoucherOrdersForSweep, voucherTableReady } from "./store";

/**
 * How old a pending order must be before the sweep touches it.
 *
 * Two minutes rather than the bills' three, because a Download order usually resolves in seconds and
 * the customer is staring at a spinner. It still has to exceed the provider's own write deadline
 * (30s) with margin, or the sweep would requery an order whose create call is still open.
 */
const MIN_AGE_MS = 2 * 60_000;

/** Rows per pass. Bounded so one pass cannot exceed the 60s cron timeout on a large backlog. */
const BATCH = 25;

/**
 * When to stop waiting quietly and tell somebody.
 *
 * Crossing this does NOT refund. The order may still be a real voucher, and refunding on a timer is
 * how a customer loses both the money and the gift card. It escalates to a human, who can look the
 * order up at the provider and decide — which is the only party with enough information to.
 */
const ESCALATE_AFTER_MS = 6 * 60 * 60_000;
const ESCALATE_AFTER_ATTEMPTS = 10;

export async function reconcilePendingVouchers(): Promise<void> {
  // Cheap guards first: no credentials or no table means there is nothing this can usefully do.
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

      /*
       * Escalate only while the order is STILL unresolved. A row that just resolved has no reason to
       * page anybody, however long it took to get there.
       */
      if (settlement.outcome === "pending" || settlement.outcome === "held") {
        await escalateIfStuck(row, ageMs, classification.reason);
      }
    } catch (err: any) {
      /*
       * A failed requery tells us nothing about the order, so the row is stamped and left exactly as it
       * was. Stamping matters: an unstamped row is picked first by `NULLS FIRST` for ever and starves
       * every other pending order behind it.
       */
      const label = isSuregiftsTimeout(err) ? "timed out" : `failed: ${String(err?.message ?? err)}`;
      console.warn(`[VoucherRecon] requery of order ${row.orderId} ${label}`);
      await bumpVoucherRequery({ orderId: row.orderId }).catch(() => {});
      await escalateIfStuck(row, ageMs, `Requery ${label}`).catch(() => {});
    }
  }
}

/**
 * Tell a human, once.
 *
 * Gated on `reconciliationStatus !== "EXCEPTION"` so a stuck row produces one alert rather than one
 * every ten minutes for ever — an alarm that repeats indefinitely is an alarm people filter.
 */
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

/**
 * Boot-and-interval scheduling, matching the bill reconciler's shape and cadence.
 *
 * Ten minutes is not arbitrary: `reconcileBoundIdempotencyKeys` runs on the same period and releases a
 * customer's idempotency key once the transaction it is bound to reaches a terminal status. A slower
 * voucher sweep would leave that key parked, and the customer blocked from retrying, for as long as the
 * gap — so these two want to be in step.
 */
export function startVoucherReconciliation(): void {
  const pass = () =>
    Promise.all([
      reconcilePendingVouchers().catch((e: any) =>
        console.error("[VoucherRecon] pass failed:", e?.message ?? e),
      ),
      /*
       * Balance refresh rides along on the same pass, and it is safe to do so because the two cannot
       * interfere: settlement writes `status`/`voucher_code_encrypted` on pending rows, this writes
       * `balance` on issued ones, and a stale balance is a display problem rather than a money one.
       *
       * It is also why a failure here is swallowed separately — a provider hiccup while reading
       * balances must never stop the sweep that resolves customers' pending purchases.
       */
      refreshVoucherBalancesFromEvents().catch((e: any) =>
        console.error("[VoucherRecon] balance refresh failed:", e?.message ?? e),
      ),
    ]).then(() => undefined);
  void pass();
  setInterval(pass, 10 * 60_000);
  console.log("[VoucherRecon] scheduled every 600s");
}
