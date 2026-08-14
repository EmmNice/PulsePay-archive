/**
 * Configuration readiness reporting.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * Several missing environment variables fail SILENTLY:
 *   - no TERMII_API_KEY   → sendSms() returns early; OTPs never send, no error
 *   - no RESEND_API_KEY   → sendEmail() returns early; same
 *   - no VAPID keys       → ephemeral keys per boot; push subs die every deploy
 *   - no PSB_VAS_DEBIT_ACCOUNT → VAS keys authenticate fine, then every airtime/
 *     data/electricity/cable vend throws at purchase time
 *
 * Each of those was previously discoverable only by tripping over it in
 * production. This module turns "is my environment complete?" into one answer.
 *
 * Kept as pure functions over an injected env so the whole matrix is testable
 * without booting Express or touching a database.
 */

/** Captured once at module load, so it reflects this process, not the request. */
const PROCESS_STARTED_AT = new Date().toISOString();

export type ReadinessCheck =
  | "database"
  | "psbWaas"
  | "psbVas"
  | "psbVasDebitAccount"
  | "psbInboundWebhook"
  | "allawee"
  | "flutterwave"
  | "flutterwaveWebhookSecret"
  | "email"
  | "sms"
  | "pushNotifications"
  | "kycEncryption";

export interface CheckImpact {
  envVars: string[];
  /** What a user cannot do while this is missing. */
  breaks: string;
  /** True when a user-facing feature is unusable, not merely degraded. */
  blocking: boolean;
}

export const READINESS_IMPACT: Record<ReadinessCheck, CheckImpact> = {
  database: {
    envVars: ["DATABASE_URL"],
    breaks: "Nothing works.",
    blocking: true,
  },
  psbWaas: {
    envVars: ["PSB_WAAS_CLIENT_ID", "PSB_WAAS_CLIENT_SECRET", "PSB_WAAS_USERNAME", "PSB_WAAS_PASSWORD"],
    breaks: "Wallets, virtual accounts and bank transfers.",
    blocking: true,
  },
  psbVas: {
    envVars: ["PSB_VAS_API_KEY", "PSB_VAS_SECRET_KEY"],
    breaks: "Airtime, data, electricity and cable.",
    blocking: true,
  },
  psbVasDebitAccount: {
    envVars: ["PSB_VAS_DEBIT_ACCOUNT"],
    breaks: "Airtime, data, electricity and cable all throw at vend time, even though the VAS keys authenticate.",
    blocking: true,
  },
  psbInboundWebhook: {
    envVars: ["PSB_WEBHOOK_USERNAME", "PSB_WEBHOOK_PASSWORD"],
    breaks: "Incoming bank transfers are never credited — 9PSB callbacks are rejected.",
    blocking: true,
  },
  allawee: {
    envVars: ["ALLAWEE_API_KEY"],
    breaks: "Virtual cards.",
    blocking: true,
  },
  flutterwave: {
    envVars: ["FLW_SECRET_KEY"],
    breaks: "Card/ATM wallet funding and the bill-payment fallback.",
    blocking: true,
  },
  flutterwaveWebhookSecret: {
    envVars: ["FLW_SECRET_HASH"],
    breaks: "Flutterwave webhooks are rejected, so card funding never settles.",
    blocking: true,
  },
  email: {
    envVars: ["RESEND_API_KEY"],
    breaks: "All email is silently skipped.",
    blocking: false,
  },
  sms: {
    envVars: ["TERMII_API_KEY"],
    breaks: "All SMS (including OTP) is silently skipped.",
    blocking: false,
  },
  pushNotifications: {
    envVars: ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"],
    breaks: "Ephemeral keys are regenerated each boot, so push subscriptions break on every deploy.",
    blocking: false,
  },
  kycEncryption: {
    envVars: ["KYC_ENCRYPTION_KEY"],
    breaks: "KYC PII may fall back to insecure encryption.",
    blocking: true,
  },
};

/**
 * Provider flags that are computed inside their own modules (each applies its
 * own rules, e.g. VAS needing both a key and a secret), passed in rather than
 * re-derived here so this module cannot drift from the real checks.
 */
export interface ProviderFlags {
  psbWaasEnabled: boolean;
  psbVasEnabled: boolean;
  psbVasDebitAccountConfigured: boolean;
  allaweeEnabled: boolean;
  flutterwaveEnabled: boolean;
  emailConfigured: boolean;
  smsConfigured: boolean;
  vapidConfigured: boolean;
}

export interface ReadinessReport {
  ready: boolean;
  nodeEnv: string;
  nodeEnvNormalised: string;
  nodeEnvHasStrayWhitespace: boolean;
  /** Switches that make the platform serve fabricated data instead of real. */
  fabricatedDataSwitches: {
    mockVirtualCards: boolean;
    testModeWalletFunding: boolean;
    anyActive: boolean;
  };
  /** Which build is actually serving — see the note in computeReadiness(). */
  deployment: { commit: string; branch: string; startedAt: string; uptimeSeconds: number };
  features: Record<string, boolean>;
  checks: Record<ReadinessCheck, { configured: boolean }>;
  missing: Array<{ check: ReadinessCheck } & CheckImpact>;
  blockingCount: number;
  note: string;
}

export function computeReadiness(env: NodeJS.ProcessEnv, flags: ProviderFlags): ReadinessReport {
  const configured: Record<ReadinessCheck, boolean> = {
    database: !!(env.PRIMARY_DATABASE_URL || env.DATABASE_URL),
    psbWaas: flags.psbWaasEnabled,
    psbVas: flags.psbVasEnabled,
    psbVasDebitAccount: flags.psbVasDebitAccountConfigured,
    psbInboundWebhook: !!(env.PSB_WEBHOOK_USERNAME && env.PSB_WEBHOOK_PASSWORD),
    allawee: flags.allaweeEnabled,
    flutterwave: flags.flutterwaveEnabled,
    flutterwaveWebhookSecret: !!env.FLW_SECRET_HASH,
    email: flags.emailConfigured,
    sms: flags.smsConfigured,
    pushNotifications: flags.vapidConfigured,
    kycEncryption: !!env.KYC_ENCRYPTION_KEY,
  };

  const checks = Object.fromEntries(
    (Object.keys(configured) as ReadinessCheck[]).map((k) => [k, { configured: configured[k] }]),
  ) as Record<ReadinessCheck, { configured: boolean }>;

  const missing = (Object.keys(configured) as ReadinessCheck[])
    .filter((k) => !configured[k])
    .map((k) => ({ check: k, ...READINESS_IMPACT[k] }));

  return {
    ready: missing.length === 0,
    // Surfaced because NODE_ENV drives cookie flags (SameSite/Secure), HSTS and
    // logging, and Railway does not set it automatically — a wrong value here is
    // a real misconfiguration that is otherwise invisible from outside.
    // JSON.stringify keeps stray whitespace visible: the live value was
    // "production " with a trailing space, which is impossible to spot unquoted.
    nodeEnv: JSON.stringify(env.NODE_ENV ?? null),
    nodeEnvNormalised: (env.NODE_ENV ?? "").trim().toLowerCase() || "(unset)",
    nodeEnvHasStrayWhitespace: (env.NODE_ENV ?? "") !== (env.NODE_ENV ?? "").trim(),

    // Any switch that makes the platform serve fabricated instead of real data.
    // Surfaced unauthenticated and on purpose: "is anything on this platform
    // fake right now?" must be answerable in one request, because the failure
    // mode is silent by nature. These are booleans, not secrets.
    fabricatedDataSwitches: {
      mockVirtualCards: env.ALLOW_MOCK_CARDS === "true",
      testModeWalletFunding: env.ALLOW_TEST_MODE === "true",
      anyActive: env.ALLOW_MOCK_CARDS === "true" || env.ALLOW_TEST_MODE === "true",
    },

    // WHICH BUILD IS ACTUALLY RUNNING.
    //
    // Railway reports a deploy as "cancelled" when a newer one supersedes it, and
    // a cancelled deploy leaves the PREVIOUS build serving. A green commit status
    // therefore does not prove the current code is live, and there was no way to
    // tell from outside the container — so a merged fix could silently not be
    // deployed. Comparing this commit against the repository HEAD settles it.
    deployment: {
      commit: (env.RAILWAY_GIT_COMMIT_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? env.GIT_COMMIT_SHA ?? "(unknown)").slice(0, 40),
      branch: env.RAILWAY_GIT_BRANCH ?? env.VERCEL_GIT_COMMIT_REF ?? "(unknown)",
      startedAt: PROCESS_STARTED_AT,
      uptimeSeconds: Math.round(process.uptime()),
    },
    // Feature-level rollups, so a caller need not know which env vars combine
    // to make a given feature work.
    features: {
      walletsAndTransfers: configured.database && configured.psbWaas,
      inboundBankFunding: configured.psbWaas && configured.psbInboundWebhook,
      bills: configured.psbVas && configured.psbVasDebitAccount,
      cardFunding: configured.flutterwave && configured.flutterwaveWebhookSecret,
      virtualCards: configured.allawee,
      otpDelivery: configured.sms || configured.email,
    },
    checks,
    missing,
    blockingCount: missing.filter((m) => m.blocking).length,
    note: "Booleans only — no secret values are returned. Security switches are reported separately at /api/admin/diag/security-config (admin only).",
  };
}

// ─── Security configuration review (admin-only) ───────────────────────────────

export interface SecurityConfigReport {
  nodeEnv: string;
  testModeEnabled: boolean;
  adminPortalKeySet: boolean;
  adminResetSecretSet: boolean;
  sessionSecretSet: boolean;
  kycEncryptionKeySet: boolean;
  flutterwaveMode: "live" | "test" | "unconfigured";
  /**
   * Which Allawee environment card issuing actually points at.
   *
   * "live" means real card issuance is attempted; "mock" means the adapter
   * fabricates cards locally regardless of the key being present. Reported
   * because the two are indistinguishable from the outside — readiness shows
   * `allawee: configured: true` in both cases — and the difference decides
   * whether a card request touches live financial infrastructure.
   */
  allaweeMode: "live" | "mock" | "unconfigured";
  corsOrigins: string;
  warnings: string[];
  productionSafe: boolean;
}

/**
 * Deliberately NOT part of the public readiness report: disclosing that a
 * test-mode funding bypass is active, or that an admin key is unset, materially
 * helps an attacker. Returns no secret values — only whether each is present and
 * whether lengths meet the minimums the code enforces.
 */
export function computeSecurityConfig(
  env: NodeJS.ProcessEnv,
  flutterwave: { enabled: boolean; isLive: boolean },
  allawee: { enabled: boolean; isLive: boolean } = { enabled: false, isLive: false },
): SecurityConfigReport {
  const sessionSecret = env.SESSION_SECRET ?? "";
  const kycKey = env.KYC_ENCRYPTION_KEY ?? "";
  const resetSecret = env.ADMIN_RESET_SECRET ?? "";
  const testMode = env.ALLOW_TEST_MODE === "true";
  const isProd = env.NODE_ENV === "production";

  const warnings: string[] = [];
  if (testMode) {
    warnings.push(
      "ALLOW_TEST_MODE=true — wallet funding can be credited WITHOUT a real payment (capped at ₦1,000,000). " +
      "Acceptable for sandbox testing; remove it before taking real customer money.",
    );
  }
  // adminPortalKeyGuard is imported in app.ts but never mounted, so ADMIN_PORTAL_KEY
  // has no effect whether or not it is set. Say so plainly rather than implying
  // protection that does not exist — a security control everyone believes is on is
  // worse than a known gap. It also cannot work as written for a browser SPA: the
  // key would have to ship inside the JS bundle, where it is public by definition.
  if (env.ADMIN_PORTAL_KEY) {
    warnings.push(
      "ADMIN_PORTAL_KEY is set but has NO effect — adminPortalKeyGuard is never mounted. " +
      "It also cannot secure a browser-based admin portal, since the key would ship in the " +
      "client bundle. Admin routes are protected by session + OTP + admin flags instead. " +
      "Safe to delete this variable.",
    );
  }
  if (!sessionSecret) {
    warnings.push("SESSION_SECRET is unset — sessions are not safely signed.");
  } else if (sessionSecret.length < 32) {
    warnings.push(`SESSION_SECRET is only ${sessionSecret.length} chars; use at least 32.`);
  }
  if (kycKey.length > 0 && kycKey.length < 32) {
    warnings.push(`KYC_ENCRYPTION_KEY is only ${kycKey.length} chars; use at least 32.`);
  }
  if (resetSecret && resetSecret.length < 24) {
    warnings.push(`ADMIN_RESET_SECRET is only ${resetSecret.length} chars; the force-reset route requires 24+ and will stay disabled.`);
  }
  if (flutterwave.enabled && !flutterwave.isLive) {
    warnings.push("Flutterwave is using a TEST key — card charges are not real. Expected during sandbox testing.");
  }
  // Fabricated-data switches. These must be impossible to leave on by accident:
  // mock card issuance previously activated silently on any non-`live_` Allawee
  // key, so the entire virtual-card product was fake while diagnostics reported
  // the provider as healthy.
  if (env.ALLOW_MOCK_CARDS === "true") {
    warnings.push(
      "ALLOW_MOCK_CARDS=true — virtual cards are FABRICATED. The PAN and CVV shown to " +
      "customers belong to no real card and cannot transact. Remove before production.",
    );
  }
  /*
   * Which Allawee environment cards point at, and whether that agrees with the
   * rest of the platform.
   *
   * A live issuing key alongside a test-mode funding bypass is the dangerous
   * combination: the operator believes the deployment is a sandbox because
   * payments are test-mode, while every card request goes to real issuing
   * infrastructure. Neither readiness nor this report said which environment
   * cards used, so there was no way to notice.
   */
  if (allawee.enabled && allawee.isLive) {
    if (testMode || (flutterwave.enabled && !flutterwave.isLive)) {
      warnings.push(
        "MIXED ENVIRONMENTS — ALLAWEE_API_KEY is a LIVE issuing key while the rest of the " +
        "platform is in test mode. Card requests go to real issuing infrastructure. Use an " +
        "Allawee test key for sandbox work, or take the platform out of test mode.",
      );
    }
  } else if (allawee.enabled) {
    warnings.push(
      "ALLAWEE_API_KEY is not a live_ key — virtual cards are issued LOCALLY as MOCK cards " +
      "and no provider call is made. Card lifecycle behaviour observed here does not " +
      "exercise the issuer.",
    );
  }

  return {
    nodeEnv: env.NODE_ENV ?? "(unset)",
    testModeEnabled: testMode,
    adminPortalKeySet: !!env.ADMIN_PORTAL_KEY,
    adminResetSecretSet: !!resetSecret,
    sessionSecretSet: !!sessionSecret,
    kycEncryptionKeySet: !!kycKey,
    flutterwaveMode: flutterwave.enabled ? (flutterwave.isLive ? "live" : "test") : "unconfigured",
    allaweeMode: allawee.enabled ? (allawee.isLive ? "live" : "mock") : "unconfigured",
    corsOrigins: env.CORS_ORIGINS ?? "(unset)",
    warnings,
    productionSafe: warnings.length === 0,
  };
}
