import { paymentConfig } from "../payment/config/PaymentConfig";
import { logSecurityEvent } from "../securityTelemetry";
import { wallets } from "../suregifts";
import { PULSEGIFTS_NAME } from "./brand";

const FLOAT_CURRENCY = "NGN";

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

export function resetVoucherFloatAlarm(): void {
  lastLevel = null;
}

export function startVoucherFloatMonitor(): void {
  const pass = () =>
    checkVoucherFloat().catch((e: any) => console.error("[VoucherFloat] pass failed:", e?.message ?? e));
  setTimeout(() => void pass(), 60_000);
  setInterval(pass, 60 * 60_000);
  console.log("[VoucherFloat] scheduled hourly");
}
