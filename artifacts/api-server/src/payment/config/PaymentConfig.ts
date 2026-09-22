import { resolveProviderHost } from "./providerEnvironment";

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
/*
 * The Swerv amount-unit rule lives in ONE place and this file asks it rather than
 * re-deriving it — see the note in `logPaymentProviderStatus`. `amounts.ts` has no imports
 * of its own, so there is no cycle here.
 */
import { describeAmountUnit, swervAmountUnit } from "../adapters/swerv/amounts";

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

  /**
   * ── VTpass — bills fallback (airtime + data) ───────────────────────────────
   *
   * Three credentials, and all three are genuinely required, because VTpass splits them by
   * HTTP verb: a GET (variation codes, wallet balance) is authenticated with `api-key` +
   * `public-key`, and a POST (pay, requery) with `api-key` + `secret-key`. An integration
   * holding only the POST pair can vend but cannot read the catalogue or check its own balance
   * — which is a half-working provider, so `enabled` demands the full set rather than letting
   * it fail later on one path.
   *
   * `VTPASS_BASE_URL` defaults to the SANDBOX host, deliberately and for the same reason the
   * Swerv block does: an incomplete configuration must fail visibly against a test system
   * rather than quietly touch production. Going live is one environment variable, no code
   * change — which is also what makes `isLive` derivable from the host instead of a separate
   * flag somebody can forget to flip.
   */
  vtpass: {
    get apiKey()    { return process.env.VTPASS_API_KEY ?? ""; },
    /** GET requests: api-key + public-key. */
    get publicKey() { return process.env.VTPASS_PUBLIC_KEY ?? ""; },
    /** POST requests: api-key + secret-key. */
    get secretKey() { return process.env.VTPASS_SECRET_KEY ?? ""; },
    /*
     * Resolved from the DECLARED provider environment (`PROVIDER_ENV`) rather than from a bare
     * sandbox fallback. Identical behaviour while `PROVIDER_ENV` is unset or `sandbox`; with
     * `PROVIDER_ENV=live` an unset `VTPASS_BASE_URL` now yields the LIVE host instead of the sandbox
     * one, which is what makes going live a key swap. See `providerEnvironment.ts`.
     */
    get baseUrl() {
      return resolveProviderHost("vtpass").url;
    },
    get enabled() { return !!(this.apiKey && this.publicKey && this.secretKey); },
    /**
     * Live is the bare `vtpass.com` host; anything else (sandbox.vtpass.com, a local stub) is
     * not. Derived from the URL actually in use so security reporting cannot be told one thing
     * while the HTTP client does another.
     */
    get isLive() {
      try {
        return new URL(this.baseUrl).hostname.toLowerCase().replace(/^www\./, "") === "vtpass.com";
      } catch {
        return false;
      }
    },
    /**
     * VTpass is PREPAID: every vend is debited from a wallet we top up in advance, and response
     * code 018 (LOW WALLET BALANCE) takes the whole provider down without warning. Surfaced so
     * readiness and the diagnostic route can alarm on it before customers meet it.
     */
    get lowBalanceThreshold() {
      const raw = Number.parseFloat(process.env.VTPASS_LOW_BALANCE_NGN ?? "");
      return Number.isFinite(raw) && raw >= 0 ? raw : 10_000;
    },
  },

  /*
   * ── Gift-card vouchers ─────────────────────────────────────────────────────
   *
   * Scoped to voucher issuance and voucher lookup, and nothing else. The provider's API also sells
   * airtime and bill payments, and this integration deliberately refuses all of it: 9PSB and VTpass
   * own that traffic here, and widening a voucher provider into bill payment by accident is the scope
   * creep the ProviderName doc warns about — the same line the Swerv block draws against payouts.
   *
   * ## Credentials are Basic auth, and the pair is not interchangeable
   *
   * The provider takes `Authorization: Basic base64(PUBLIC_KEY:SECRET)` — the public key is the
   * username and the secret is the password. Both are required for EVERY call, unlike VTpass where
   * the credential is chosen by verb, so `enabled` demands the pair rather than either half.
   *
   * ## There is a third requirement that is not a credential
   *
   * The provider enforces an IP allowlist: requests from an unlisted egress IP are refused no matter
   * how correct the keys are. That cannot be represented as an env var, so it cannot be checked here
   * — but it IS the most likely reason a correctly-configured deployment gets 401/403 on every call,
   * which is why `suregifts.ts` says so in the error it raises rather than leaving somebody to guess.
   */
  suregifts: {
    /** Basic auth username. */
    get publicKey() { return process.env.SUREGIFTS_PUBLIC_KEY ?? ""; },
    /** Basic auth password. Never logged, never returned by a diagnostic. */
    get secretKey() { return process.env.SUREGIFTS_SECRET_KEY ?? ""; },
    /*
     * Resolved from the DECLARED provider environment rather than a bare sandbox fallback, so going
     * live is a key swap and not a code change. Same reasoning as the vtpass block above.
     */
    get baseUrl() {
      return resolveProviderHost("suregifts").url;
    },
    get enabled() { return !!(this.publicKey && this.secretKey); },
    /**
     * Live is the bare `onlinebusiness.suregifts.com` host. The staging host differs by a
     * `staging-` prefix only, so this compares the WHOLE hostname — a `startsWith`/`endsWith` test
     * would read staging as live, and a provider environment that reports itself wrongly is worse
     * than one that is simply unset.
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
     * Vouchers are PREPAID, like VTpass: every order draws down a float we top up in advance, and an
     * exhausted float takes the whole product down without warning. Surfaced so readiness and the
     * float sweep can alarm on it before customers meet an order that cannot be filled.
     */
    get lowBalanceThreshold() {
      const raw = Number.parseFloat(process.env.SUREGIFTS_LOW_BALANCE_NGN ?? "");
      return Number.isFinite(raw) && raw >= 0 ? raw : 50_000;
    },
    /**
     * The webhook signing secret — a FOURTH credential, and a separate one.
     *
     * It is not the API secret key and not derivable from it: the provider mints one secret per
     * webhook URL, so two configured endpoints have two different secrets. Kept distinct here so
     * nobody reaches for `secretKey` when verifying an inbound signature, which would fail every
     * delivery while looking entirely reasonable in review.
     *
     * Empty means inbound webhooks cannot be verified, and an unverifiable webhook must be REFUSED
     * rather than trusted — a forged `ORDER_UPDATED` carrying an attacker's chosen payload is a way
     * to mark orders issued that were never bought.
     */
    get webhookSecret() { return process.env.SUREGIFTS_WEBHOOK_SECRET ?? ""; },
    get webhooksVerifiable() { return !!this.webhookSecret; },
  },

  /*
   * ── Virtual cards, issuer-independent ──────────────────────────────────────
   *
   * These settings belong to the card PRODUCT, not to whoever issues it. They used
   * to live in a vendor-named block, which read as "this vendor's mock switch" and
   * was in fact the platform-wide one: `CARDS_ARE_FABRICATED` in
   * `card_provider_adapter.ts` is derived from it and gates issuance for every
   * issuer. When that vendor was retired the flag would have been deleted with it,
   * silently turning fabrication back on by removing the thing that reported it.
   */
  cards: {
    /**
     * Mock card issuance — EXPLICIT OPT-IN ONLY.
     *
     * This used to be `!enabled || !isLive`, so ANY sandbox or test issuer key
     * silently switched the whole virtual-card product into fabrication: a
     * generated PAN, a generated CVV, and a `MOCK-` card id, all persisted and
     * shown to the customer as real credentials. The issuer diagnostic reported
     * `authOk: true` throughout, because the API key authenticated fine — the
     * cards simply were never created at the issuer. That is precisely the class of
     * hidden mock data that must not exist on a platform heading for production,
     * and production still carries four `MOCK-` cards from that era.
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
  },

  // ── Swerv / Swervpay (USD virtual cards) ───────────────────────────────────
  //
  // Scoped to card issuance and card management. Swerv's API also offers
  // payouts, wallets, collections, bills and BVN lookup, and the adapter
  // deliberately refuses all of them: 9PSB owns banking in this platform, and
  // widening a card provider into money movement by accident is exactly the kind
  // of scope creep the ProviderName doc warns about.
  swerv: {
    get businessId() { return process.env.SWERV_BUSINESS_ID ?? ""; },
    get secretKey()  { return process.env.SWERV_SECRET_KEY ?? ""; },
    /**
     * API base URL, including the `/api/v1` prefix Swerv's spec declares.
     *
     * Defaults to the SANDBOX host. That direction is deliberate: an incomplete
     * configuration should reach the sandbox and fail visibly, never issue a real
     * card against production credentials. Production must be set explicitly.
     */
    get baseUrl() {
      /*
       * Was `process.env.SWERV_BASE_URL ?? "https://sandbox.swervpay.co/api/v1"` — a bare fallback
       * that never reached `resolveProviderBaseUrl`'s production guard, so an unset variable pointed
       * production at the sandbox for the whole life of the deployment. Now resolved from the declared
       * environment: unchanged under `sandbox`, and the live host under `live`.
       */
      return resolveProviderHost("swerv").url;
    },
    /** True once the base URL points at the production host. */
    get isLive() {
      return /(^|\/\/)api\.swervpay\.co/.test(this.baseUrl);
    },
    get enabled() { return !!(this.businessId && this.secretKey); },

    /**
     * Shared secret compared against the `X-SWERV-SECRET` header on standard
     * webhook deliveries. Generated when the webhook is created in Swerv's
     * dashboard.
     */
    get webhookSecret() { return process.env.SWERV_WEBHOOK_SECRET ?? ""; },
    /**
     * HMAC signing key for the one confidential event
     * (`card.contactless.activation`), which is signed rather than
     * shared-secret authenticated. Separate variable because it is a different
     * key with a different verification procedure.
     */
    get webhookSigningKey() { return process.env.SWERV_WEBHOOK_SIGNING_KEY ?? ""; },
    /** True when webhooks cannot be authenticated and must therefore be rejected. */
    get webhookUnverifiable() { return !this.webhookSecret; },

    /**
     * Scheme and product tier used for new USD cards.
     *
     * Swerv's Create Card page constrains the combinations:
     *   USD + VISA       → DEFAULT | LITE | COOPERATE
     *   USD + MASTERCARD → LITE only
     * VISA/DEFAULT is the default because it is the only USD combination that
     * needs no extra identity payload (LITE additionally requires a phone number
     * and a document; COOPERATE requires company data PulsePay does not hold for
     * individual customers). `SwervAdapter` validates the pairing before sending.
     */
    /**
     * MASTERCARD, because that is the card programme PulsePay contracted.
     *
     * This defaulted to VISA, on the reasoning that VISA/DEFAULT is the only USD combination needing
     * no extra identity payload. That is true of Swerv's API and false of our agreement: PulsePay's
     * USD product is a Mastercard, so the default was quietly requesting a brand we do not sell.
     *
     * `SWERV_USD_CARD_ISSUER=VISA` still overrides it, so this is a default and not a lock.
     */
    get usdCardIssuer() {
      const v = (process.env.SWERV_USD_CARD_ISSUER ?? "MASTERCARD").toUpperCase();
      return v === "VISA" ? "VISA" : "MASTERCARD";
    },
    /**
     * `null` means "derive it from the issuer", and that is the point.
     *
     * This used to default to `"DEFAULT"` independently of the issuer, which made an illegal pairing
     * reachable by setting one variable: Swerv's USD Mastercard supports LITE and nothing else, so
     * `SWERV_USD_CARD_ISSUER=MASTERCARD` on its own produced
     *
     *     Swerv does not support USD/MASTERCARD/DEFAULT
     *
     * from our own adapter — an operator switching to the brand we actually sell would have broken
     * card issuance and been told it was a support problem.
     *
     * Two independent variables that must agree is a configuration trap. When an issuer has exactly
     * one legal type there is nothing to configure, so `resolveCardProduct` fills it in; an explicit
     * value is still honoured and still validated, so a genuine choice (VISA has three) is unaffected.
     */
    get usdCardType(): string | null {
      const raw = (process.env.SWERV_USD_CARD_TYPE ?? "").trim().toUpperCase();
      if (!raw) return null;
      return raw === "LITE" || raw === "COOPERATE" || raw === "DEFAULT" ? raw : null;
    },

    /**
     * Whether the adapter may call Swerv's fund/withdraw endpoints.
     *
     * **Now defaults ON.** The gate existed because PulsePay's ledger, FX and fee
     * rules for a Swerv card were undefined, and moving customer money under
     * unapproved assumptions was the wrong risk to take. Those rules arrived on
     * 2026-09-01: $3 issuance, $2.00 monthly maintenance, top-up and withdrawal fees
     * from the existing configuration, and all NGN↔USD conversion through the central
     * admin-configured FX system in `cards/fx.ts`. With the rules defined and
     * implemented, refusing to fund a card is no longer the safe option — it is just
     * a broken card.
     *
     * The flag stays so money movement can be switched off without a deploy: pointing
     * a currency at a new issuer, or an FX misconfiguration, are both situations where
     * an operator wants funding stopped in seconds.
     *
     * Note what this does NOT control: the FX calculation. That lives entirely in
     * `cards/fx.ts` and reads the admin panel, so this flag cannot change a rate or a
     * fee — only whether the issuer is called at all.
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
  /*
   * Fabrication is reported on its own line, and only when it is ON.
   *
   * It used to be a parenthetical on a vendor's status line, which is the wrong place
   * for it twice over: it is a property of the card product rather than of one issuer,
   * and it was printed on every boot as `effectiveMock=false` — a line an operator
   * learns to skip. Cards that cannot transact being handed to customers deserves a
   * warning that only appears when it is true.
   */
  if (cards.mockCardsAllowed) {
    console.warn(
      "[PaymentConfig] ⚠ ALLOW_MOCK_CARDS=true — virtual cards are FABRICATED locally. " +
        "They carry a real-looking PAN, are stored like real cards, and can never transact.",
    );
  }
  /*
   * The amount unit is read from `swervAmountUnit()`, NOT re-derived here.
   *
   * This line used to compute it independently as
   * `process.env.SWERV_AMOUNT_UNIT === "minor" ? "minor" : "major"`, which is the exact
   * inverse of the real default. `amounts.ts` sends MINOR units unless explicitly
   * overridden — Swerv confirmed the smallest-currency-unit convention — so with the
   * variable unset, as it is in every environment, the startup log announced "major" while
   * the adapter multiplied by 100.
   *
   * That is the worst possible field to be wrong about in a log. A wrong unit is a
   * hundred-fold money error, this line is the thing an operator reads to check it, and it
   * confidently stated the opposite of the truth. Two copies of one rule is how that
   * happens; there is now one copy and the log asks it.
   */
  const swervUnit = swervAmountUnit();
  console.log(
    `[PaymentConfig] Swerv (USD virtual cards): ${
      swerv.enabled ? (swerv.isLive ? "LIVE" : "sandbox") : "❌ disabled"
    } (${swerv.usdCardIssuer}/${swerv.usdCardType}, amountUnit=${swervUnit})`,
  );
  if (swerv.enabled && swervUnit === "major") {
    /*
     * Only reachable by setting SWERV_AMOUNT_UNIT=major explicitly, which contradicts what
     * Swerv have confirmed. It exists as a no-deploy escape hatch in case they change or
     * were wrong, so it must not be silent — every amount on the wire is then 100× smaller
     * than the conversion Swerv expect.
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
   * Swerv is issuing cards that cannot be funded.
   *
   * Issuance is deliberately NOT gated on money movement — the whole point of this
   * integration is that card infrastructure can be exercised before the ledger rules
   * exist. But that combination charges a customer an issuance fee for a card with no
   * way to put money on it, which is fine in sandbox and not fine in production. Warned
   * loudly rather than blocked, because blocking it would defeat the sandbox work; the
   * rollout order in docs/swerv-card-integration.md is what keeps it out of production.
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
