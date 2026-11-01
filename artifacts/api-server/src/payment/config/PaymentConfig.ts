import { resolveProviderHost } from "./providerEnvironment";

/**
 * Payment configuration, read from environment variables. No credentials in code.
 * Properties are lazy getters so process.env changes (e.g. in tests) apply at call time.
 *
 * 9PSB BVN verification and wallet operations need PSB_WAAS_USERNAME, PSB_WAAS_PASSWORD,
 * PSB_WAAS_CLIENT_ID, PSB_WAAS_CLIENT_SECRET and PSB_BASE_URL. If any of the first four is
 * missing, BVN verification falls back to dev-mode auto-approve, which must not happen in production.
 * Optional: PAYMENT_REQUEST_TIMEOUT_MS (default 30000), PAYMENT_MAX_RETRIES (default 3).
 * Runtime checks: GET /api/diag/kyc-provider and GET /api/diag/psb.
 */

import { isProduction, testModeAllowed } from "../../env";
// The Swerv amount-unit rule lives only in amounts.ts (no imports, so no cycle).
import { describeAmountUnit, swervAmountUnit } from "../adapters/swerv/amounts";

export const paymentConfig = Object.freeze({
  // 9PSB WAAS, the primary banking provider.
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

  // Flutterwave: card funding and bills only. Virtual accounts, identity and outbound
  // transfers belong to 9PSB.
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

  /*
   * Suregifts gift-card vouchers: issuance and lookup only, not its airtime or bills.
   * Auth is `Basic base64(PUBLIC_KEY:SECRET)` on every call, so both keys are required.
   * Suregifts also enforces an IP allowlist, the usual cause of 401/403 with correct keys.
   */
  suregifts: {
    /** Basic auth username. */
    get publicKey() { return process.env.SUREGIFTS_PUBLIC_KEY ?? ""; },
    /** Basic auth password. Never logged, never returned by a diagnostic. */
    get secretKey() { return process.env.SUREGIFTS_SECRET_KEY ?? ""; },
    // Resolved from the declared provider environment, so going live needs no code change.
    get baseUrl() {
      return resolveProviderHost("suregifts").url;
    },
    get enabled() { return !!(this.publicKey && this.secretKey); },
    /**
     * Live is exactly `onlinebusiness.suregifts.com`. Staging differs only by a `staging-` prefix,
     * so compare the whole hostname.
     */
    get isLive() {
      try {
        return (
          new URL(this.baseUrl).hostname.toLowerCase().replace(/^www\./, "") ===
          "onlinebusiness.suregifts.com"
        );
      } catch {
        return false;
      }
    },
    /**
     * Float level (naira) below which readiness and the float sweep alarm. Vouchers draw on a
     * prepaid float, and an empty float stops all orders.
     */
    get lowBalanceThreshold() {
      const raw = Number.parseFloat(process.env.SUREGIFTS_LOW_BALANCE_NGN ?? "");
      return Number.isFinite(raw) && raw >= 0 ? raw : 50_000;
    },
    /**
     * Webhook signing secret, separate from `secretKey`. Suregifts issues one per webhook URL.
     * When empty, inbound webhooks must be refused, since a forged `ORDER_UPDATED` could mark
     * unpaid orders as issued.
     */
    get webhookSecret() { return process.env.SUREGIFTS_WEBHOOK_SECRET ?? ""; },
    get webhooksVerifiable() { return !!this.webhookSecret; },
  },

  /*
   * Virtual-card product settings, independent of issuer. `CARDS_ARE_FABRICATED` in
   * `card_provider_adapter.ts` derives from this and gates issuance for every issuer.
   */
  cards: {
    /**
     * Mock card issuance (generated PAN, CVV and `MOCK-` id). Requires ALLOW_MOCK_CARDS=true
     * and a non-production environment; otherwise a failing issuer returns an error.
     * Production still holds four legacy `MOCK-` cards.
     */
    get mockCardsAllowed() {
      return (process.env.ALLOW_MOCK_CARDS ?? "false") === "true" && !isProduction;
    },
  },

  // Swerv (USD virtual cards): card issuance and management only. The adapter refuses
  // Swerv's payouts, wallets, collections, bills and BVN lookup; 9PSB owns banking.
  swerv: {
    get businessId() { return process.env.SWERV_BUSINESS_ID ?? ""; },
    get secretKey()  { return process.env.SWERV_SECRET_KEY ?? ""; },
    /**
     * API base URL, including Swerv's `/api/v1` prefix.
     * Resolved from the declared provider environment: sandbox host under `sandbox`, live host under `live`.
     */
    get baseUrl() {
      return resolveProviderHost("swerv").url;
    },
    /** True once the base URL points at the production host. */
    get isLive() {
      return /(^|\/\/)api\.swervpay\.co/.test(this.baseUrl);
    },
    get enabled() { return !!(this.businessId && this.secretKey); },

    /** Shared secret compared with the `X-SWERV-SECRET` header on standard webhooks. */
    get webhookSecret() { return process.env.SWERV_WEBHOOK_SECRET ?? ""; },
    /** HMAC key for `card.contactless.activation`, the one event that is signed rather than shared-secret. */
    get webhookSigningKey() { return process.env.SWERV_WEBHOOK_SIGNING_KEY ?? ""; },
    /** True when webhooks cannot be authenticated and must therefore be rejected. */
    get webhookUnverifiable() { return !this.webhookSecret; },

    /**
     * Scheme for new USD cards. Swerv allows USD + VISA with DEFAULT, LITE or COOPERATE, and
     * USD + MASTERCARD with LITE only. `SwervAdapter` validates the pairing before sending.
     */
    /**
     * Defaults to MASTERCARD, the card programme PulsePay contracted.
     * `SWERV_USD_CARD_ISSUER=VISA` overrides it.
     */
    get usdCardIssuer() {
      const v = (process.env.SWERV_USD_CARD_ISSUER ?? "MASTERCARD").toUpperCase();
      return v === "VISA" ? "VISA" : "MASTERCARD";
    },
    /**
     * `null` means derive the type from the issuer in `resolveCardProduct` (MASTERCARD allows only LITE).
     * An explicit value is still honoured and validated.
     */
    get usdCardType(): string | null {
      const raw = (process.env.SWERV_USD_CARD_TYPE ?? "").trim().toUpperCase();
      if (!raw) return null;
      return raw === "LITE" || raw === "COOPERATE" || raw === "DEFAULT" ? raw : null;
    },

    /**
     * Whether the adapter may call Swerv's fund/withdraw endpoints. Defaults on.
     * Set SWERV_ALLOW_MONEY_MOVEMENT=false to stop funding without a deploy. It does not affect
     * FX rates or fees, which come from the admin-configured system in `cards/fx.ts`.
     */
    get moneyMovementAllowed() {
      return (process.env.SWERV_ALLOW_MONEY_MOVEMENT ?? "true") !== "false";
    },

    /** Per-request abort timeout, ms. Falls back to the shared payment timeout. */
    get requestTimeoutMs() {
      const raw = process.env.SWERV_REQUEST_TIMEOUT_MS;
      const parsed = raw ? parseInt(raw, 10) : NaN;
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
      return parseInt(process.env.PAYMENT_REQUEST_TIMEOUT_MS ?? "30000", 10);
    },
  },

  shared: {
    /**
     * Session secret used for HMAC signing (doc tokens, etc.).
     * Production throws if it is missing or short, since a known key lets anyone mint tokens.
     * Outside production a development key is returned.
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
     * well as flag-gated (see testModeAllowed in ../../env).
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
  const { psb, flutterwave, cards, swerv } = paymentConfig;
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
  // Warn only when card fabrication is on.
  if (cards.mockCardsAllowed) {
    console.warn(
      "[PaymentConfig] ⚠ ALLOW_MOCK_CARDS=true — virtual cards are FABRICATED locally. " +
        "They carry a real-looking PAN, are stored like real cards, and can never transact.",
    );
  }
  /*
   * Read the unit from `swervAmountUnit()` rather than re-deriving it. Swerv takes minor units
   * by default, so `process.env.SWERV_AMOUNT_UNIT === "minor" ? "minor" : "major"` gets the unset
   * case wrong, and a wrong unit is a hundred-fold money error.
   */
  const swervUnit = swervAmountUnit();
  console.log(
    `[PaymentConfig] Swerv (USD virtual cards): ${
      swerv.enabled ? (swerv.isLive ? "LIVE" : "sandbox") : "❌ disabled"
    } (${swerv.usdCardIssuer}/${swerv.usdCardType}, amountUnit=${swervUnit})`,
  );
  if (swerv.enabled && swervUnit === "major") {
    /*
     * SWERV_AMOUNT_UNIT=major is an escape hatch that contradicts Swerv's confirmed convention,
     * so warn: every amount sent is then 100x smaller than Swerv expect.
     */
    console.warn(`[PaymentConfig] ⚠ Swerv amounts: ${describeAmountUnit()}`);
  }
  if (swerv.enabled && swerv.webhookUnverifiable) {
    console.warn(
      "[PaymentConfig] ⚠ SWERV_WEBHOOK_SECRET is not set — Swerv webhooks will be REJECTED.",
    );
  }
  if (swerv.enabled && swerv.moneyMovementAllowed) {
    console.warn(
      "[PaymentConfig] ⚠ SWERV_ALLOW_MONEY_MOVEMENT=true — Swerv card fund/withdraw calls are ENABLED. " +
        "Confirm the ledger and fee rules for Swerv are defined before leaving this on.",
    );
  }
  /*
   * Issuance is not gated on money movement, so Swerv can issue (and charge for) cards that
   * cannot be funded. Warned rather than blocked so sandbox testing works; see
   * docs/swerv-card-integration.md for the rollout order.
   */
  const usdCardsAtSwerv = (process.env.PROVIDER_CARD_ISSUING_USD ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .includes("swerv");
  if (usdCardsAtSwerv && !swerv.moneyMovementAllowed) {
    const how = swerv.isLive ? "🚨 PRODUCTION" : "sandbox";
    console.warn(
      `[PaymentConfig] ⚠ ${how}: USD cards are routed to Swerv while SWERV_ALLOW_MONEY_MOVEMENT ` +
        "is off — cards can be issued (and issuance fees charged) but NOT funded. " +
        "Intended for sandbox testing only.",
    );
  }
}
