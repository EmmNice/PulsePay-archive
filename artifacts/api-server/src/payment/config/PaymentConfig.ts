/**
 * Centralized Payment Configuration
 *
 * Single source of truth for all payment-related environment variables.
 * No hardcoded credentials anywhere — all values flow from env vars.
 *
 * All properties are lazy getters so that changes to process.env
 * (e.g. in tests) are always reflected at call time, not module load time.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * REQUIRED ENVIRONMENT VARIABLES FOR 9PSB BVN/KYC VERIFICATION
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The following environment variables MUST be set for BVN verification
 * (identity/initiate) and wallet operations to work:
 *
 *   PSB_WAAS_USERNAME      - 9PSB WAAS API username (provided by 9PSB)
 *   PSB_WAAS_PASSWORD      - 9PSB WAAS API password (provided by 9PSB)
 *   PSB_WAAS_CLIENT_ID     - 9PSB WAAS OAuth client ID (provided by 9PSB)
 *   PSB_WAAS_CLIENT_SECRET - 9PSB WAAS OAuth client secret (provided by 9PSB)
 *   PSB_BASE_URL           - 9PSB API base URL (e.g. http://102.216.128.75:9090
 *                            for sandbox, production URL provided at go-live)
 *
 * When ANY of the first four are missing, `psbWaasEnabled` evaluates to false
 * and BVN verification falls back to dev-mode auto-approve. This is safe for
 * local development but must NEVER happen in production.
 *
 * Additional optional env vars:
 *   PAYMENT_REQUEST_TIMEOUT_MS - Timeout for all 9PSB requests in ms (default: 30000)
 *   PAYMENT_MAX_RETRIES        - Max retry attempts for retryable errors (default: 3)
 *
 * To verify configuration status at runtime, hit:
 *   GET /api/diag/kyc-provider  (returns boolean presence, no secrets)
 *   GET /api/diag/psb           (includes auth connectivity test)
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Usage:
 *   import { paymentConfig } from "../config/PaymentConfig.js";
 *   const key = paymentConfig.flutterwave.secretKey;
 */

import { isProduction, testModeAllowed } from "../../env";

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
     *
     * AND a non-production environment. The flag alone is not enough: the
     * production deployment was found running with the sibling ALLOW_TEST_MODE
     * flag set, which is exactly how a fabrication switch reaches production. A
     * mocked card in production would hand a real customer a real-looking PAN for
     * a card that does not exist at the issuer and can never transact — so the
     * environment has to agree, not just the flag.
     */
    get mockCardsAllowed() {
      return (process.env.ALLOW_MOCK_CARDS ?? "false") === "true" && !isProduction;
    },
    get effectiveMock() { return this.mockCardsAllowed; },
  },

  // ── Shared ─────────────────────────────────────────────────────────────────
  shared: {
    /**
     * Session secret used for HMAC signing (doc tokens, etc.).
     *
     * The literal `"dev_session_secret"` fallback is gone. This value signs
     * tokens that ARE the authorisation for what they unlock, so a predictable
     * key means anybody who has read this open-source repository can mint a valid
     * one. `kyc.ts` removed the identical fallback from its own copy of this
     * getter and explains why; the module doc at the top of this file claims "no
     * hardcoded credentials anywhere", and this line was the exception to it.
     *
     * Production refuses rather than degrades. Outside production a development
     * key is still returned, so a local checkout runs without configuration — but
     * a deployment cannot silently sign with a value from source control.
     */
    get sessionSecret() {
      const secret = process.env.SESSION_SECRET;
      if (secret && secret.length >= 16) return secret;
      if (isProduction) {
        throw new Error(
          "SESSION_SECRET is not set (or is shorter than 16 characters) — refusing to sign " +
            "with a predictable key. Set SESSION_SECRET to at least 32 random characters.",
        );
      }
      return "dev_session_secret";
    },
    /**
     * Allow test-mode card funding (no real payment provider configured).
     * Credits a wallet with no payment behind it, so it is environment-gated as
     * well as flag-gated — see testModeAllowed in ../../env.
     */
    get allowTestMode() { return testModeAllowed; },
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
