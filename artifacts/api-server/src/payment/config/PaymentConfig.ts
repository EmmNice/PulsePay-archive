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
 *   const key = paymentConfig.flutterwave.secretKey;
 */

export const paymentConfig = Object.freeze({
  // ── 9PSB WAAS (PRIMARY banking provider) ───────────────────────────────────
  psb: {
    get username()     { return process.env.PSB_WAAS_USERNAME ?? ""; },
    get password()     { return process.env.PSB_WAAS_PASSWORD ?? ""; },
    get clientId()     { return process.env.PSB_WAAS_CLIENT_ID ?? ""; },
    get clientSecret() { return process.env.PSB_WAAS_CLIENT_SECRET ?? ""; },
    get baseUrl()      { return process.env.PSB_BASE_URL ?? ""; },
    get enabled() {
      return !!(this.username && this.password && this.clientId && this.clientSecret);
    },
  },

  // ── Flutterwave (FALLBACK — card/ATM funding + bills ONLY) ─────────────────
  // Deliberately scoped. Flutterwave must NOT be used for virtual accounts,
  // identity verification, or outbound transfers — 9PSB owns those.
  flutterwave: {
    get secretKey()  { return process.env.FLW_SECRET_KEY ?? ""; },
    get publicKey()  { return process.env.FLW_PUBLIC_KEY ?? ""; },
    /** Dashboard-configured secret hash used to authenticate webhooks. */
    get secretHash() { return process.env.FLW_SECRET_HASH ?? ""; },
    get baseUrl()    { return process.env.FLW_BASE_URL ?? "https://api.flutterwave.com"; },
    get enabled()    { return !!this.secretKey; },
    get isLive() {
      return this.secretKey.startsWith("FLWSECK-") && !this.secretKey.includes("_TEST");
    },
    /** True when webhooks cannot be authenticated and must be rejected. */
    get webhookUnverifiable() { return !this.secretHash; },
  },

  // ── Allawee ────────────────────────────────────────────────────────────────
  allawee: {
    get apiKey()  { return process.env.ALLAWEE_API_KEY ?? ""; },
    get baseUrl() { return process.env.ALLAWEE_BASE_URL ?? "https://api.allawee.com"; },
    get enabled() { return !!this.apiKey; },
    get isLive()  { return this.apiKey.startsWith("live_"); },
    /**
     * Mock card issuance — EXPLICIT OPT-IN ONLY.
     *
     * This used to be `!enabled || !isLive`, so ANY sandbox/test Allawee key
     * silently switched the whole virtual-card product into fabrication: a
     * generated PAN, a generated CVV, and a `MOCK-` card id, all persisted and
     * shown to the customer as real credentials. `/api/diag/allawee` reported
     * `authOk: true` throughout, because the API key authenticated fine — the
     * cards simply were never created at Allawee. That is precisely the class of
     * hidden mock data that must not exist on a platform heading for production.
     *
     * Now it requires ALLOW_MOCK_CARDS=true. Absent that, an unconfigured or
     * failing issuer produces an error, not an invented card.
     */
    get mockCardsAllowed() { return (process.env.ALLOW_MOCK_CARDS ?? "false") === "true"; },
    get effectiveMock() { return this.mockCardsAllowed; },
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
  const { psb, flutterwave, allawee } = paymentConfig;
  console.log(
    `[PaymentConfig] 9PSB WAAS (primary): ${psb.enabled ? "✅ configured" : "❌ disabled"}`,
  );
  console.log(
    `[PaymentConfig] Flutterwave (fallback: card funding + bills): ${
      flutterwave.enabled ? (flutterwave.isLive ? "LIVE" : "test") : "❌ disabled"
    }`,
  );
  if (flutterwave.enabled && flutterwave.webhookUnverifiable) {
    console.warn(
      "[PaymentConfig] ⚠ FLW_SECRET_HASH is not set — Flutterwave webhooks will be REJECTED.",
    );
  }
  console.log(
    `[PaymentConfig] Allawee (virtual cards): ${allawee.enabled ? (allawee.isLive ? "LIVE" : "sandbox/test") : "❌ disabled"} (effectiveMock=${allawee.effectiveMock})`,
  );
}
