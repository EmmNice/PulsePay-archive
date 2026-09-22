/**
 * Watching our own prepaid float with the gift-card provider.
 *
 * ## Why this exists separately from the `02` alarm
 *
 * `classifySuregifts` already raises a critical event the moment a purchase comes back `02`
 * (Insufficient Wallet balance — ours, not the customer's). That alarm is correct and it is also too
 * late: it fires because a real customer met an empty float, was refused, and had to be refunded. The
 * first person to hit the wall is the notification.
 *
 * This is the approach to the wall. It reads the balance on a schedule and says something while there is
 * still time to top up, which is the difference between an operator acting on a warning and an operator
 * explaining a morning of failed purchases.
 *
 * Two thresholds rather than one, because they are different events:
 *
 *   · **Empty** (`<= 0`) — the product is down. Every purchase will fail identically. `critical`.
 *   · **Low** (`< lowBalanceThreshold`) — still selling, but not for long. `high`, and it must not be
 *     `critical` or the two become indistinguishable and the useful one gets muted.
 */
import { paymentConfig } from "../payment/config/PaymentConfig";
import { logSecurityEvent } from "../securityTelemetry";
import { wallets } from "../suregifts";
import { PULSEGIFTS_NAME } from "./brand";

/** The currency the float is spent in. A USD balance does not fund a naira voucher. */
const FLOAT_CURRENCY = "NGN";

/**
 * Don't repeat the same alarm every pass.
 *
 * An alarm that fires every ten minutes for a week is an alarm people filter, and then the one that
 * matters arrives already muted. The state is in-process on purpose: a restart re-alarming once is the
 * correct behaviour — a fresh process has no idea whether anybody saw the last one.
 */
let lastLevel: "ok" | "low" | "empty" | null = null;

export async function checkVoucherFloat(): Promise<void> {
  if (!paymentConfig.suregifts.enabled) return;

  let balance: number | null = null;
  try {
    const { wallets: list } = await wallets();
    const ngn = list.find(
      (w) => typeof w.currency === "string" && w.currency.trim().toUpperCase() === FLOAT_CURRENCY,
    );
    balance = typeof ngn?.balance === "number" && Number.isFinite(ngn.balance) ? ngn.balance : null;
  } catch (err: any) {
    /*
     * A failed read is NOT an empty float, and must not raise the float alarm — a provider outage would
     * otherwise page somebody about money that is sitting there perfectly intact. Logged and dropped;
     * the next pass tries again.
     */
    console.warn(`[VoucherFloat] could not read the float: ${String(err?.message ?? err)}`);
    return;
  }

  if (balance === null) {
    console.warn(`[VoucherFloat] no ${FLOAT_CURRENCY} wallet in the provider's reply`);
    return;
  }

  const threshold = paymentConfig.suregifts.lowBalanceThreshold;
  const level: "ok" | "low" | "empty" = balance <= 0 ? "empty" : balance < threshold ? "low" : "ok";

  if (level === "ok") {
    if (lastLevel && lastLevel !== "ok") {
      // Worth one line: it closes the incident for whoever is reading the log.
      console.log(`[VoucherFloat] float recovered — ₦${balance.toLocaleString("en-NG")}`);
    }
    lastLevel = "ok";
    return;
  }

  if (level === lastLevel) return;
  lastLevel = level;

  if (level === "empty") {
    void logSecurityEvent("voucher_float_exhausted", {
      severity: "critical",
      details:
        `The ${PULSEGIFTS_NAME} float is EMPTY (₦${balance.toLocaleString("en-NG")}). No gift card can ` +
        `be issued to anyone until it is topped up. Customers will be refused and refunded, and the ` +
        `product should be switched off with vouchers_enabled if a top-up is not imminent.`,
    }).catch(() => {});
    return;
  }

  void logSecurityEvent("voucher_float_low", {
    severity: "high",
    details:
      `The ${PULSEGIFTS_NAME} float is low: ₦${balance.toLocaleString("en-NG")} against a threshold of ` +
      `₦${threshold.toLocaleString("en-NG")}. Still selling, but top up before it runs out — an empty ` +
      `float refuses every purchase.`,
  }).catch(() => {});
}

/** For tests: forget the last alarm level. */
export function resetVoucherFloatAlarm(): void {
  lastLevel = null;
}

/**
 * Hourly, and deliberately not on the ten-minute reconciliation cadence.
 *
 * The float moves when customers buy, not when we ask, so a faster poll would add provider calls
 * without shortening the warning by anything that matters. An hour is well inside the time it takes to
 * spend a sensible float, and it keeps this off the critical path entirely.
 */
export function startVoucherFloatMonitor(): void {
  const pass = () =>
    checkVoucherFloat().catch((e: any) => console.error("[VoucherFloat] pass failed:", e?.message ?? e));
  // Delayed off the boot path: a provider read is never worth racing the migrations.
  setTimeout(() => void pass(), 60_000);
  setInterval(pass, 60 * 60_000);
  console.log("[VoucherFloat] scheduled hourly");
}
