/**
 * Startup Environment Validation
 * Runs before any routes are registered.
 * In production: crashes the process with a clear log if critical vars are missing.
 * In development: warns but continues.
 */

import { logger } from "./lib/logger";
import { aiConfig } from "./ai/config/AIConfig";
import { emailConfig } from "./email/config";
import { activeEmailProvider, activeEmailProviderProblem } from "./email/registry";
import { storageConfig } from "./documentStorage/config/StorageConfig";

interface EnvCheck {
  name: string;
  valid: () => boolean;
  message: string;
  severity: "critical" | "warn";
  prodOnly: boolean;
}

function check(): void {
  // NOTE: deliberately reads the RAW value, unlike the trimmed `isProduction`
  // helper in env.ts used by the security controls.
  //
  // A production run here calls process.exit(1) when SESSION_SECRET is missing or
  // under 32 chars. Switching this to the trimmed comparison would turn an
  // unrelated cleanup (NODE_ENV was "production " with a trailing space) into an
  // immediate crash-loop on any deployment whose secret happens to be short —
  // taking a working service down as a side effect of a config tidy-up.
  //
  // So fail-fast stays keyed to the literal value: it activates when the operator
  // corrects NODE_ENV, which is a deliberate, observable action they control.
  const isProd = process.env.NODE_ENV === "production";

  const checks: EnvCheck[] = [
    // ── Always required ──────────────────────────────────────────────────────
    {
      name: "DATABASE_URL or PRIMARY_DATABASE_URL",
      valid: () => !!(process.env.DATABASE_URL || process.env.PRIMARY_DATABASE_URL),
      message: "At least one database connection string must be set.",
      severity: "critical",
      prodOnly: false,
    },

    // ── Production critical ──────────────────────────────────────────────────
    {
      name: "SESSION_SECRET",
      valid: () => !!process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32,
      message: "SESSION_SECRET must be set and at least 32 characters (use: openssl rand -hex 32).",
      severity: "critical",
      prodOnly: true,
    },
    {
      name: "ADMIN_USER_ID",
      valid: () => !!process.env.ADMIN_USER_ID,
      message: "ADMIN_USER_ID not set — using default value. Set explicitly in Railway for production.",
      severity: "warn",
      prodOnly: true,
    },
    {
      name: "ADMIN_EMAIL",
      valid: () => !!process.env.ADMIN_EMAIL,
      message: "ADMIN_EMAIL not set — using default (info@pulsepay.com.ng). Set explicitly in Railway for production.",
      severity: "warn",
      prodOnly: true,
    },

    // ── Production warnings ──────────────────────────────────────────────────
    {
      name: "FLW_SECRET_KEY",
      valid: () => !!process.env.FLW_SECRET_KEY,
      message: "FLW_SECRET_KEY not set — card/ATM wallet funding and the bill-payment fallback will be disabled.",
      severity: "warn",
      prodOnly: true,
    },
    {
      name: "FLW_SECRET_HASH",
      valid: () => !!process.env.FLW_SECRET_HASH,
      message: "FLW_SECRET_HASH not set — Flutterwave webhooks CANNOT be authenticated and will be rejected, so card funding will never settle.",
      severity: "warn",
      prodOnly: true,
    },
    {
      name: "PSB_WAAS credentials (USERNAME/PASSWORD/CLIENT_ID/CLIENT_SECRET)",
      valid: () => !!(process.env.PSB_WAAS_USERNAME && process.env.PSB_WAAS_PASSWORD && process.env.PSB_WAAS_CLIENT_ID && process.env.PSB_WAAS_CLIENT_SECRET),
      message: "9PSB WAAS credentials not fully set — bank list, account name enquiry, and disbursements (wallet_other_banks) will be unavailable.",
      severity: "warn",
      prodOnly: true,
    },
    {
      /*
       * The card issuer, by role.
       *
       * This named the previous issuer's API key and said a missing one meant "virtual cards
       * will run in mock mode" — untrue since fabrication became an explicit ALLOW_MOCK_CARDS
       * opt-in. Missing credentials mean issuance FAILS, which is the safer behaviour and the
       * opposite of what the warning claimed.
       */
      name: "SWERV_BUSINESS_ID / SWERV_SECRET_KEY",
      valid: () => !!(process.env.SWERV_BUSINESS_ID && process.env.SWERV_SECRET_KEY),
      message:
        "Card-issuer credentials not set — virtual card issuance will FAIL (it does not fall " +
        "back to fabricating cards; that needs ALLOW_MOCK_CARDS outside production).",
      severity: "warn",
      prodOnly: true,
    },
    {
      /*
       * Provider-agnostic. Checking RESEND_API_KEY by name warned about a missing
       * Resend credential even on a deployment that had deliberately moved to
       * another provider, and stayed silent about the case that actually matters:
       * EMAIL_PROVIDER naming a provider this build has no adapter for.
       */
      name: "EMAIL_PROVIDER",
      valid: () => {
        const provider = activeEmailProvider();
        return !!provider && provider.enabled && emailConfig.providerSupported;
      },
      get message(): string {
        return (
          activeEmailProviderProblem() ??
          `Email is not deliverable — EMAIL_PROVIDER="${emailConfig.providerName}" has no credentials configured.`
        );
      },
      severity: "warn",
      prodOnly: true,
    } as EnvCheck,
    {
      /*
       * Provider-agnostic on purpose. This used to check GEMINI_API_KEY and warn
       * that "AI support chat will be disabled", which stopped being true the
       * moment a second provider existed: a deployment running on Bedrock would
       * be warned about a missing key it does not use, and one with no provider
       * at all would look fine as long as an unused Gemini key was present.
       */
      name: "AI provider (AI_PROVIDER + credentials)",
      valid: () => aiConfig.bedrock.configured || aiConfig.gemini.configured,
      message:
        "No AI provider is configured — PulseAssist and Fin will fall back to non-model responses. " +
        "Set AI_PROVIDER=bedrock with AWS_REGION and credentials, or AI_PROVIDER=gemini with GEMINI_API_KEY.",
      severity: "warn",
      prodOnly: true,
    },
    {
      name: "KYC_ENCRYPTION_KEY",
      valid: () => !!process.env.KYC_ENCRYPTION_KEY && process.env.KYC_ENCRYPTION_KEY.length >= 32,
      message: "KYC_ENCRYPTION_KEY not set or too short — PII encryption will use an insecure fallback key.",
      severity: "warn",
      prodOnly: true,
    },
    /*
     * Document durability.
     *
     * `warn`, not `critical`, even though losing AML records is severe — a
     * critical check calls process.exit(1) in production, and refusing to boot
     * the whole platform (wallets, transfers, bills) because Tier 3 uploads are
     * not durable would take down far more than it protects. It is also what
     * `verify-bundle.mjs` runs into, which boots with NODE_ENV=production and no
     * S3 variables at all.
     *
     * The loud version of this lives where it can be acted on: the readiness
     * report marks it blocking, and computeSecurityConfig words it plainly.
     */
    {
      name: "KYC_S3_BUCKET",
      valid: () => storageConfig.provider === "s3" && storageConfig.s3.configured,
      message:
        "No durable document storage — KYC identity documents will be written to the container " +
        "filesystem and DESTROYED on the next deploy or restart. Set KYC_S3_BUCKET with " +
        "AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.",
      severity: "warn",
      prodOnly: true,
    },
  ];

  const failures: EnvCheck[] = [];
  const warnings: EnvCheck[] = [];

  for (const c of checks) {
    if (c.prodOnly && !isProd) continue;
    if (!c.valid()) {
      if (c.severity === "critical") {
        failures.push(c);
      } else {
        warnings.push(c);
      }
    }
  }

  if (warnings.length > 0) {
    console.warn("\n⚠️  Environment warnings (non-fatal):");
    for (const w of warnings) {
      console.warn(`   WARN  ${w.name}: ${w.message}`);
    }
    console.warn("");
  }

  if (failures.length > 0) {
    console.error("\n🚨  STARTUP VALIDATION FAILED — PROCESS CANNOT START\n");
    console.error("  The following required environment variables are missing or malformed:\n");
    for (const f of failures) {
      console.error(`  ✗  ${f.name}`);
      console.error(`       ${f.message}\n`);
    }
    console.error("  Set all missing variables in your environment and restart.\n");

    if (isProd) {
      process.exit(1);
    } else {
      console.warn("  ⚠️  Development mode: continuing despite missing critical vars.\n");
    }
  }
}

export function validateEnvironment(): void {
  try {
    check();
    logger.info("Environment validation passed");
  } catch (err) {
    console.error("[startup-validation] Unexpected error during validation:", err);
    if (process.env.NODE_ENV === "production") process.exit(1);
  }
}
