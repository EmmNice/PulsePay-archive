/**
 * Centralized Payment Configuration
 *
 * Single source of truth for all payment-related environment variables.
 * No hardcoded credentials anywhere — all values flow from env vars.
 *
 * All properties are lazy getters so that changes to process.env
 * (e.g. in tests) are always reflected at call time, not module load time.
 *
 * Usage:
 *   import { paymentConfig } from "../config/PaymentConfig.js";
 *   const key = paymentConfig.monnify.apiKey;
 */

export const paymentConfig = Object.freeze({
  // ── Monnify ────────────────────────────────────────────────────────────────
  monnify: {
    get apiKey()       { return process.env.MONNIFY_API_KEY ?? ""; },
    get secretKey()    { return process.env.MONNIFY_SECRET_KEY ?? ""; },
    get contractCode() { return process.env.MONNIFY_CONTRACT_CODE ?? ""; },
    get baseUrl()      { return process.env.MONNIFY_BASE_URL ?? "https://sandbox.monnify.com"; },
    get enabled()  { return !!(this.apiKey && this.secretKey && this.contractCode); },
    get isSandbox() { return this.baseUrl.includes("sandbox.monnify.com"); },
  },

  // ── Paystack ───────────────────────────────────────────────────────────────
  paystack: {
    get secretKey() { return process.env.PAYSTACK_SECRET_KEY ?? ""; },
    get publicKey() { return process.env.PAYSTACK_PUBLIC_KEY ?? ""; },
    get baseUrl()   { return process.env.PAYSTACK_BASE_URL ?? "https://api.paystack.co"; },
    get enabled()   { return !!this.secretKey; },
  },

  // ── Allawee ────────────────────────────────────────────────────────────────
  allawee: {
    get apiKey()  { return process.env.ALLAWEE_API_KEY ?? ""; },
    get baseUrl() { return process.env.ALLAWEE_BASE_URL ?? "https://api.allawee.com"; },
    get enabled() { return !!this.apiKey; },
    get isLive()  { return this.apiKey.startsWith("live_"); },
    /** Effective mock: no key, or test/sandbox key without live_ prefix */
    get effectiveMock() { return !this.enabled || !this.isLive; },
  },

  // ── Shared ─────────────────────────────────────────────────────────────────
  shared: {
    /** Session secret used for HMAC signing (doc tokens, etc.) */
    get sessionSecret() { return process.env.SESSION_SECRET ?? "dev_session_secret"; },
    /** Allow test-mode card funding (no real payment provider configured) */
    get allowTestMode() { return (process.env.ALLOW_TEST_MODE ?? "false") === "true"; },
    /** Abort timeout per provider request, ms */
    get requestTimeoutMs() {
      return parseInt(process.env.PAYMENT_REQUEST_TIMEOUT_MS ?? "30000", 10);
    },
    /** Max retry attempts for retryable errors */
    get maxRetries() {
      return parseInt(process.env.PAYMENT_MAX_RETRIES ?? "3", 10);
    },
  },
});

/** Log provider readiness on startup — call once from server/index.ts. */
export function logPaymentProviderStatus(): void {
  const { monnify, paystack, allawee } = paymentConfig;
  console.log(
    `[PaymentConfig] Monnify: ${monnify.enabled ? (monnify.isSandbox ? "sandbox" : "LIVE") : "❌ disabled"}`,
  );
  console.log(
    `[PaymentConfig] Paystack: ${paystack.enabled ? "✅ configured" : "❌ disabled"}`,
  );
  console.log(
    `[PaymentConfig] Allawee: ${allawee.enabled ? (allawee.isLive ? "LIVE" : "sandbox/test") : "❌ disabled"} (effectiveMock=${allawee.effectiveMock})`,
  );
}
