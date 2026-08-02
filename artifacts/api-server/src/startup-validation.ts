/**
 * Startup Environment Validation
 * Runs before any routes are registered.
 * In production: crashes the process with a clear log if critical vars are missing.
 * In development: warns but continues.
 */

import { logger } from "./lib/logger";

interface EnvCheck {
  name: string;
  valid: () => boolean;
  message: string;
  severity: "critical" | "warn";
  prodOnly: boolean;
}

function check(): void {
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
      name: "MONNIFY_SECRET_KEY",
      valid: () => !!process.env.MONNIFY_SECRET_KEY,
      message: "MONNIFY_SECRET_KEY not set — payment webhooks will be unverified (mock mode).",
      severity: "warn",
      prodOnly: true,
    },
    {
      name: "MONNIFY_CONTRACT_CODE",
      valid: () => !!process.env.MONNIFY_CONTRACT_CODE,
      message: "MONNIFY_CONTRACT_CODE not set — virtual account creation will be disabled.",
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
      name: "PSB_BASE_URL2",
      valid: () => !!process.env.PSB_BASE_URL2,
      message: "PSB_BASE_URL2 not set — wallet_other_banks (disbursements) will fall back to PSB_BASE_URL. Confirm the correct second host with 9PSB.",
      severity: "warn",
      prodOnly: true,
    },
    {
      name: "ALLAWEE_API_KEY",
      valid: () => !!process.env.ALLAWEE_API_KEY,
      message: "ALLAWEE_API_KEY not set — virtual cards will run in mock mode.",
      severity: "warn",
      prodOnly: true,
    },
    {
      name: "RESEND_API_KEY",
      valid: () => !!process.env.RESEND_API_KEY,
      message: "RESEND_API_KEY not set — email notifications will be disabled.",
      severity: "warn",
      prodOnly: true,
    },
    {
      name: "GEMINI_API_KEY",
      valid: () => !!process.env.GEMINI_API_KEY,
      message: "GEMINI_API_KEY not set — AI support chat will be disabled.",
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
    {
      name: "MONNIFY_IP_WHITELIST_ENABLED",
      valid: () => process.env.MONNIFY_IP_WHITELIST_ENABLED === "true",
      message: "MONNIFY_IP_WHITELIST_ENABLED is not 'true' — webhook IP allowlist is disabled in production.",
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
