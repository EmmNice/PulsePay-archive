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
  const isProd = process.env.NODE_ENV === "production";

  const checks: EnvCheck[] = [
    {
      name: "DATABASE_URL or PRIMARY_DATABASE_URL",
      valid: () => !!(process.env.DATABASE_URL || process.env.PRIMARY_DATABASE_URL),
      message: "At least one database connection string must be set.",
      severity: "critical",
      prodOnly: false,
    },

    {
      name: "SESSION_SECRET",
      valid: () => !!process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32,
      message: "SESSION_SECRET must be set and at least 32 characters (use: openssl rand -hex 32).",
      severity: "critical",
      prodOnly: true,
    },
    {
      name: "ADMIN_USER_ID",
      valid: () => (process.env.ADMIN_USER_ID ?? "").trim().length > 0,
      message: "ADMIN_USER_ID is not configured — no user will be recognized as the bootstrap super admin.",
      severity: "warn",
      prodOnly: true,
    },
    {
      name: "ADMIN_EMAIL",
      valid: () => (process.env.ADMIN_EMAIL ?? "").trim().length > 0,
      message: "ADMIN_EMAIL is not configured — no email address will be reserved or granted bootstrap super-admin privileges, and /api/admin/force-reset will be unavailable.",
      severity: "warn",
      prodOnly: true,
    },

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
      name: "SWERV_BUSINESS_ID / SWERV_SECRET_KEY",
      valid: () => !!(process.env.SWERV_BUSINESS_ID && process.env.SWERV_SECRET_KEY),
      message:
        "Card-issuer credentials not set — virtual card issuance will FAIL (it does not fall " +
        "back to fabricating cards; that needs ALLOW_MOCK_CARDS outside production).",
      severity: "warn",
      prodOnly: true,
    },
    {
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
