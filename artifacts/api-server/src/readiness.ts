const PROCESS_STARTED_AT = new Date().toISOString();

import {
  isTestModeAllowed,
  isTestModeRefused,
  mockCardsAllowedIn,
  mockCardsRefusedIn,
  providerUrlWarnings,
  PROVIDER_URL_FALLBACKS,
} from "./env";
import { providerEnvironmentReport } from "./payment/config/providerEnvironment";
import { psbReferenceEraIssue } from "./psb-reference-era";
import { recentProviderFailures } from "./providerDiag";

type BillsRouting = {
  chain: string[];
  configured: string[];
  health: Record<
    string,
    { healthy: boolean; consecutiveFailures: number; shunnedForMs: number | null; lastFailure?: string }
  >;
  wouldRouteTo: string | null;
};

let billsRoutingProvider: (() => BillsRouting) | null = null;

export function setBillsRoutingProvider(fn: () => BillsRouting): void {
  billsRoutingProvider = fn;
}

function readBillsRouting(): BillsRouting {
  try {
    return (
      billsRoutingProvider?.() ?? {
        chain: [],
        configured: [],
        health: {},
        wouldRouteTo: null,
      }
    );
  } catch {
    return { chain: [], configured: [], health: {}, wouldRouteTo: null };
  }
}

export type ReadinessCheck =
  | "database"
  | "psbWaas"
  | "psbVas"
  | "psbVasDebitAccount"
  | "psbVasReferenceEra"
  | "vtpass"
  | "suregifts"
  | "suregiftsWebhook"
  | "psbInboundWebhook"
  | "swerv"
  | "cardIssuing"
  | "flutterwave"
  | "flutterwaveWebhookSecret"
  | "swervWebhookSecret"
  | "providerHostsLive"
  | "email"
  | "inboundEmail"
  | "sms"
  | "pushNotifications"
  | "androidAppLinks"
  | "appleUniversalLinks"
  | "kycEncryption"
  | "documentStorage"
  | "aiAssistant";

export interface CheckImpact {
  envVars: string[];
  breaks: string;
  blocking: boolean;
}

const CARD_ISSUER_ENV_VARS = ["SWERV_BUSINESS_ID", "SWERV_SECRET_KEY"] as const;

const CARD_ISSUER_FLAGS = ["swervEnabled"] as const satisfies readonly (keyof ProviderFlags)[];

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
  psbVasReferenceEra: {
    envVars: ["PSB_VAS_REFERENCE_ERA"],
    breaks:
      "Fresh database transaction IDs can reuse old 9PSB references, so new vends are disabled until a permanent globally unique namespace is configured.",
    blocking: true,
  },
  vtpass: {
    envVars: ["VTPASS_API_KEY", "VTPASS_PUBLIC_KEY", "VTPASS_SECRET_KEY"],
    breaks: "The airtime/data fallback. 9PSB still vends; there is just nothing behind it.",
    blocking: false,
  },
  suregifts: {
    envVars: ["SUREGIFTS_PUBLIC_KEY", "SUREGIFTS_SECRET_KEY"],
    breaks:
      "Gift-card vouchers cannot be bought. Nothing else is affected — the product is behind " +
      "vouchers_enabled, which ships false.",
    blocking: false,
  },
  suregiftsWebhook: {
    envVars: ["SUREGIFTS_WEBHOOK_SECRET"],
    breaks:
      "Gift-card completion notifications are refused as unverifiable. Purchases still work and " +
      "still resolve, but only on the slower reconciliation sweep rather than the moment the " +
      "provider finishes.",
    blocking: false,
  },
  psbInboundWebhook: {
    envVars: ["PSB_WEBHOOK_USERNAME", "PSB_WEBHOOK_PASSWORD"],
    breaks: "Incoming bank transfers are never credited — 9PSB callbacks are rejected.",
    blocking: true,
  },
  swerv: {
    envVars: [...CARD_ISSUER_ENV_VARS],
    breaks: "Virtual cards — Swerv is the current issuer for both USD and NGN.",
    blocking: false,
  },
  cardIssuing: {
    envVars: [...CARD_ISSUER_ENV_VARS],
    breaks: "Virtual cards entirely — no card issuer is configured, so issuance fails rather than inventing a card.",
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
  swervWebhookSecret: {
    envVars: ["SWERV_WEBHOOK_SECRET"],
    breaks:
      "Swerv webhooks are rejected, so card withdrawals never settle — the card is debited and the wallet is never credited.",
    blocking: true,
  },
  providerHostsLive: {
    envVars: Object.keys(PROVIDER_URL_FALLBACKS),
    breaks:
      "A provider base URL points at a sandbox or plaintext host in production. Catalogue prices are fabricated and vends are refused, so bills are debited and refunded.",
    blocking: true,
  },
  email: {
    envVars: ["EMAIL_PROVIDER", "RESEND_API_KEY"],
    breaks: "All email is silently skipped — no OTPs, no support acknowledgements, no alerts.",
    blocking: false,
  },
  inboundEmail: {
    envVars: ["RESEND_WEBHOOK_SECRET"],
    breaks:
      "Customers cannot open or reply to a support case by email — inbound mail is rejected unverified.",
    blocking: false,
  },
  aiAssistant: {
    envVars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    breaks:
      "The assistant answers nothing — every AI reply falls back to the generic unavailable message. AI_PROVIDER names a provider whose credentials are not reachable by the server process.",
    blocking: false,
  },
  sms: {
    envVars: ["SMS_PROVIDER", "TERMII_API_KEY"],
    breaks:
      "All SMS (including OTP) is silently skipped — and because phone verification is mandatory, " +
      "the fixed sandbox code stays armed to keep signup possible.",
    blocking: false,
  },
  pushNotifications: {
    envVars: ["EXPO_ACCESS_TOKEN"],
    breaks:
      "Push is sent unauthenticated. Expo still accepts it, but so would anyone else who learns a device token — and tokens are not secrets, they travel through our own API.",
    blocking: false,
  },
  androidAppLinks: {
    envVars: ["ANDROID_APP_CERT_FINGERPRINTS"],
    breaks:
      "/.well-known/assetlinks.json answers 404, so Android App Links never verify and an https://pulsepay.com.ng/app link opens the browser instead of the app.",
    blocking: false,
  },
  appleUniversalLinks: {
    envVars: ["APPLE_APP_TEAM_ID"],
    breaks:
      "/.well-known/apple-app-site-association answers 404, so iOS Universal Links never verify and an https://pulsepay.com.ng/app link opens Safari instead of the app.",
    blocking: false,
  },
  kycEncryption: {
    envVars: ["KYC_ENCRYPTION_KEY"],
    breaks: "KYC PII may fall back to insecure encryption.",
    blocking: true,
  },
  documentStorage: {
    envVars: ["KYC_S3_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    breaks:
      "KYC identity documents are written to the container filesystem and are DESTROYED on the next deploy or restart.",
    blocking: true,
  },
};

export interface ProviderFlags {
  recentBillVends?: { at: string | null; kind: string; provider: string | null; status: string }[];
  psbWaasEnabled: boolean;
  psbVasEnabled: boolean;
  /** Credentials can remain usable for recovery while new vending is disabled by a missing era. */
  psbVasRecoveryEnabled?: boolean;
  psbVasDebitAccountConfigured: boolean;
  vtpassEnabled: boolean;
  swervEnabled: boolean;
  flutterwaveEnabled: boolean;
  emailConfigured: boolean;
  inboundEmailConfigured: boolean;
  emailProvider: string | null;
  emailProviderProblem: string | null;
  smsConfigured: boolean;
  smsProvider?: string | null;
  smsProviderProblem?: string | null;
  expoPushConfigured: boolean;
  androidAppLinksConfigured: boolean;
  appleUniversalLinksConfigured: boolean;
  aiConfigured: boolean;
  aiProvider: string;
  aiCredentialSource: string;
  documentStorageDurable: boolean;
  documentStorageProvider: string;
}

function sandboxPhoneOtpIsActive(env: NodeJS.ProcessEnv): boolean {
  return (
    !smsCredentialPresent(env) &&
    isTestModeAllowed(env) &&
    /^\d{6}$/.test((env.SANDBOX_PHONE_OTP ?? "").trim())
  );
}

const SMS_PROVIDER_ENV_VARS: Readonly<Record<string, readonly string[]>> = {
  termii: ["TERMII_API_KEY"],
};

export function smsEnvVarsFor(providerName: string): readonly string[] {
  return SMS_PROVIDER_ENV_VARS[providerName.toLowerCase()] ?? ["SMS_PROVIDER"];
}

function smsCredentialPresent(env: NodeJS.ProcessEnv): boolean {
  const name = (env.SMS_PROVIDER ?? "termii").trim().toLowerCase();
  const vars = SMS_PROVIDER_ENV_VARS[name];
  if (!vars) return false;
  return vars.every((v) => !!(env[v] ?? "").trim());
}

export interface ReadinessReport {
  ready: boolean;
  nodeEnv: string;
  nodeEnvNormalised: string;
  nodeEnvHasStrayWhitespace: boolean;
  fabricatedDataSwitches: {
    mockVirtualCards: boolean;
    mockVirtualCardsRequestedButRefused: boolean;
    testModeWalletFunding: boolean;
    testModeRequestedButRefused: boolean;
    sandboxPhoneOtpActive: boolean;
    anyActive: boolean;
  };
  providerUrlWarnings: string[];
  providerEnvironment: ReturnType<typeof providerEnvironmentReport>;
  bills: {
    chain: string[];
    configured: string[];
    health: Record<
      string,
      { healthy: boolean; consecutiveFailures: number; shunnedForMs: number | null; lastFailure?: string }
    >;
    wouldRouteTo: string | null;
    recentVends: { at: string | null; kind: string; provider: string | null; status: string }[];
  };
  email: {
    provider: string | null;
    outbound: boolean;
    inbound: boolean;
    problem: string | null;
    lastFailure: { at: string; operation: string; message: string } | null;
  };
  ai: {
    provider: string;
    configured: boolean;
    credentialSource: string;
  };
  documentStorage: {
    provider: string;
    durable: boolean;
  };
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
    psbVas: flags.psbVasRecoveryEnabled ?? flags.psbVasEnabled,
    psbVasDebitAccount: flags.psbVasDebitAccountConfigured,
    psbVasReferenceEra:
      !(flags.psbVasRecoveryEnabled ?? flags.psbVasEnabled) ||
      psbReferenceEraIssue(env.PSB_VAS_REFERENCE_ERA) === null,
    vtpass: flags.vtpassEnabled,
    suregifts: !!(env.SUREGIFTS_PUBLIC_KEY && env.SUREGIFTS_SECRET_KEY),
    suregiftsWebhook: !!env.SUREGIFTS_WEBHOOK_SECRET,
    psbInboundWebhook: !!(env.PSB_WEBHOOK_USERNAME && env.PSB_WEBHOOK_PASSWORD),
    swerv: flags.swervEnabled,
    cardIssuing: CARD_ISSUER_FLAGS.some((k) => flags[k]),
    flutterwave: flags.flutterwaveEnabled,
    flutterwaveWebhookSecret: !!env.FLW_SECRET_HASH,
    swervWebhookSecret: !!env.SWERV_WEBHOOK_SECRET,
    providerHostsLive: (() => {
      const nodeEnv = (env.NODE_ENV ?? "").trim().toLowerCase();
      const hosted = !!(env.RAILWAY_ENVIRONMENT || env.RAILWAY_SERVICE_ID || env.RAILWAY_PROJECT_ID);
      const productionish = nodeEnv === "production" || (nodeEnv === "" && hosted);
      if (!productionish) return true;
      return providerUrlWarnings(env).length === 0;
    })(),
    email: flags.emailConfigured,
    inboundEmail: flags.inboundEmailConfigured,
    sms: flags.smsConfigured,
    pushNotifications: flags.expoPushConfigured,
    androidAppLinks: flags.androidAppLinksConfigured,
    appleUniversalLinks: flags.appleUniversalLinksConfigured,
    kycEncryption: !!env.KYC_ENCRYPTION_KEY,
    documentStorage: flags.documentStorageDurable,
    aiAssistant: flags.aiConfigured,
  };

  const checks = Object.fromEntries(
    (Object.keys(configured) as ReadinessCheck[]).map((k) => [k, { configured: configured[k] }]),
  ) as Record<ReadinessCheck, { configured: boolean }>;

  const missing = (Object.keys(configured) as ReadinessCheck[])
    .filter((k) => !configured[k])
    .map((k) => {
      const impact = READINESS_IMPACT[k];
      if (k === "email" && flags.emailProviderProblem) {
        return { check: k, ...impact, envVars: ["EMAIL_PROVIDER"], breaks: flags.emailProviderProblem };
      }
      if (k === "sms") {
        if (flags.smsProviderProblem) {
          return { check: k, ...impact, envVars: ["SMS_PROVIDER"], breaks: flags.smsProviderProblem };
        }
        return { check: k, ...impact, envVars: [...smsEnvVarsFor(flags.smsProvider ?? "termii")] };
      }
      if (k === "documentStorage") {
        const forced = (env.DOCUMENT_STORAGE ?? env.STORAGE_PROVIDER ?? "").trim().toLowerCase();
        if (forced === "local" || forced === "local-disk" || forced === "disk") {
          return {
            check: k,
            ...impact,
            envVars: ["DOCUMENT_STORAGE"],
            breaks:
              "DOCUMENT_STORAGE forces local disk, so KYC documents are DESTROYED on the next deploy. " +
              "Remove that variable to use the configured bucket.",
          };
        }
      }
      return { check: k, ...impact };
    });

  return {
    ready: missing.length === 0,

    email: {
      provider: flags.emailProvider,
      outbound: flags.emailConfigured,
      inbound: flags.inboundEmailConfigured,
      problem: flags.emailProviderProblem,

      lastFailure: (() => {
        const recent = recentProviderFailures().find((f) => f.provider === "email");
        return recent ? { at: recent.at, operation: recent.operation, message: recent.message } : null;
      })(),
    },

    ai: {
      provider: flags.aiProvider,
      configured: flags.aiConfigured,
      credentialSource: flags.aiCredentialSource,
    },

    documentStorage: {
      provider: flags.documentStorageProvider,
      durable: flags.documentStorageDurable,
    },
    nodeEnv: JSON.stringify(env.NODE_ENV ?? null),
    nodeEnvNormalised: (env.NODE_ENV ?? "").trim().toLowerCase() || "(unset)",
    nodeEnvHasStrayWhitespace: (env.NODE_ENV ?? "") !== (env.NODE_ENV ?? "").trim(),

    fabricatedDataSwitches: {
      mockVirtualCards: mockCardsAllowedIn(env),
      mockVirtualCardsRequestedButRefused: mockCardsRefusedIn(env),
      testModeWalletFunding: isTestModeAllowed(env),
      testModeRequestedButRefused: isTestModeRefused(env),
      sandboxPhoneOtpActive: sandboxPhoneOtpIsActive(env),
      anyActive: mockCardsAllowedIn(env) || isTestModeAllowed(env),
    },

    providerUrlWarnings: providerUrlWarnings(env),
    providerEnvironment: providerEnvironmentReport(env),

    bills: { ...readBillsRouting(), recentVends: flags.recentBillVends ?? [] },

    deployment: {
      commit: (env.RAILWAY_GIT_COMMIT_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? env.GIT_COMMIT_SHA ?? "(unknown)").slice(0, 40),
      branch: env.RAILWAY_GIT_BRANCH ?? env.VERCEL_GIT_COMMIT_REF ?? "(unknown)",
      startedAt: PROCESS_STARTED_AT,
      uptimeSeconds: Math.round(process.uptime()),
    },
    features: {
      walletsAndTransfers: configured.database && configured.psbWaas,
      inboundBankFunding: configured.psbWaas && configured.psbInboundWebhook,
      bills:
        (configured.psbVas && configured.psbVasDebitAccount && configured.psbVasReferenceEra) ||
        configured.vtpass ||
        configured.flutterwave,
      cardFunding: configured.flutterwave && configured.flutterwaveWebhookSecret,
      virtualCards: configured.cardIssuing,
      otpDelivery: configured.sms || configured.email,
      kycTier3Review: configured.database && configured.documentStorage,
    },
    checks,
    missing,
    blockingCount: missing.filter((m) => m.blocking).length,
    note: "Booleans only — no secret values are returned. Security switches are reported separately at /api/admin/diag/security-config (admin only).",
  };
}

export interface SecurityConfigReport {
  nodeEnv: string;
  testModeEnabled: boolean;
  adminPortalKeySet: boolean;
  adminHostConfigured: boolean;
  adminResetSecretSet: boolean;
  sessionSecretSet: boolean;
  kycEncryptionKeySet: boolean;
  flutterwaveMode: "live" | "test" | "unconfigured";
  cardIssuerMode: "provider-live" | "provider-test" | "fabricated" | "disabled";
  documentStorageMode: "s3" | "local-disk" | "local-disk-ephemeral";
  corsOrigins: string;
  warnings: string[];
  productionSafe: boolean;
}

export function computeSecurityConfig(
  env: NodeJS.ProcessEnv,
  flutterwave: { enabled: boolean; isLive: boolean },
  cardIssuer: { enabled: boolean; isLive: boolean } = { enabled: false, isLive: false },
  documentStorage: { provider: string; durable: boolean } = { provider: "local-disk", durable: false },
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
  if (env.ADMIN_PORTAL_KEY) {
    warnings.push(
      "ADMIN_PORTAL_KEY is set but is no longer read by anything — adminPortalKeyGuard has " +
      "been removed. Set ADMIN_HOST to restrict the admin panel to its own hostname, and " +
      "delete this variable."
    );
  }
  if (!(env.ADMIN_HOST ?? "").trim()) {
    warnings.push(
      "ADMIN_HOST is unset — /admin, /admin-login and /api/admin/* are served from the same " +
      "host as the customer app. Set it (e.g. admin.pulsepay.com.ng) so the customer origin " +
      "returns 404 for the admin surface."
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
  if (mockCardsAllowedIn(env)) {
    warnings.push(
      "ALLOW_MOCK_CARDS=true — virtual cards are FABRICATED. The PAN and CVV shown to " +
      "customers belong to no real card and cannot transact. Remove before production.",
    );
  }
  if (mockCardsRefusedIn(env)) {
    warnings.push(
      "ALLOW_MOCK_CARDS=true but NODE_ENV=production, so it is being REFUSED — cards are " +
      "real. Nothing is fabricated. Remove the flag: it is inert here but not in staging.",
    );
  }
  if (cardIssuer.enabled && cardIssuer.isLive && (testMode || (flutterwave.enabled && !flutterwave.isLive))) {
    warnings.push(
      "MIXED ENVIRONMENTS — the card issuer holds LIVE credentials while the rest of the " +
      "platform is in test mode. Card requests reach real issuing infrastructure. Use the " +
      "issuer's test credentials for sandbox work, or take the platform out of test mode.",
    );
  }

  if (isProd && !documentStorage.durable) {
    warnings.push(
      "KYC DOCUMENTS ARE NOT DURABLE — identity documents are written to the container " +
      "filesystem, which Railway destroys on every deploy and restart. Uploaded passports, " +
      "licences and utility bills are being permanently lost while the database keeps " +
      "pointing at them, and these are AML records with a retention obligation. " +
      "Set KYC_S3_BUCKET and verify with POST /api/admin/diag/storage/self-test.",
    );
  }

  return {
    nodeEnv: env.NODE_ENV ?? "(unset)",
    testModeEnabled: testMode,
    adminPortalKeySet: !!env.ADMIN_PORTAL_KEY,
    adminHostConfigured: !!(env.ADMIN_HOST ?? "").trim(),
    adminResetSecretSet: !!resetSecret,
    sessionSecretSet: !!sessionSecret,
    kycEncryptionKeySet: !!kycKey,
    flutterwaveMode: flutterwave.enabled ? (flutterwave.isLive ? "live" : "test") : "unconfigured",
    cardIssuerMode: mockCardsAllowedIn(env)
      ? "fabricated"
      : !cardIssuer.enabled
        ? "disabled"
        : cardIssuer.isLive
          ? "provider-live"
          : "provider-test",
    documentStorageMode:
      documentStorage.provider === "s3" && documentStorage.durable
        ? "s3"
        : isProd
          ? "local-disk-ephemeral"
          : "local-disk",
    corsOrigins: env.CORS_ORIGINS ?? "(unset)",
    warnings,
    productionSafe: warnings.length === 0,
  };
}
