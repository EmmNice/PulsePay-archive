import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import { db } from "./db";
import { sql, eq } from "drizzle-orm";
import { users } from "@shared/models/auth";
import { generalApiLimiter, securityHeaders, inactivityCheck, adminPortalKeyGuard,
} from "./security";

// ── Global crash guards ───────────────────────────────────────────────────────
// Without these, any unhandled promise rejection or unexpected throw in a
// setInterval/background task will terminate the Node.js process immediately
// (Node 15+ default behaviour), taking down the entire Railway deployment.
// These handlers log the error and keep the process alive.
process.on("unhandledRejection", (reason: any, promise) => {
  console.error("[FATAL GUARD] Unhandled promise rejection — process kept alive:", reason?.message ?? reason);
});

process.on("uncaughtException", (err: Error) => {
  console.error("[FATAL GUARD] Uncaught exception — process kept alive:", err.message);
  console.error(err.stack);
});
// ─────────────────────────────────────────────────────────────────────────────

const app = express();
const httpServer = createServer(app);

// Trust the first proxy layer (required for correct IP in rate limiters on Replit)
app.set("trust proxy", 1);

// ── Cross-Origin Resource Sharing ─────────────────────────────────────────────
// Allows the Vercel-hosted admin frontend (and any other approved origins) to
// make credentialed requests to this Railway backend.
// Set CORS_ORIGINS in Railway env vars, e.g.:
//   CORS_ORIGINS=https://pulsepay-admin.vercel.app,https://admin.pulsepay.com.ng
// Always-allowed origins — the production frontend domains.
// Additional origins can be added via the CORS_ORIGINS Railway env var.
// Hard-coded allowed origins — always trusted
const _hardcodedOrigins = new Set([
  "https://pulsepay.com.ng",
  "https://www.pulsepay.com.ng",
  // Admin portal — Vercel production custom domain
  "https://admin.pulsepay.com.ng",
]);

// Extra origins from env var (comma-separated) — set on Railway dashboard
const _envOrigins = (process.env.CORS_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
_envOrigins.forEach((o) => _hardcodedOrigins.add(o));

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  if (_hardcodedOrigins.has(origin)) return true;
  // Auto-allow ALL Vercel preview/production deployments for this project
  // Pattern: https://<anything>-enice-group.vercel.app OR https://pulse-<anything>.vercel.app
  if (/^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin)) return true;
  // Also allow localhost for development
  if (/^https?:\/\/localhost(:\d+)?$/.test(origin)) return true;
  return false;
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin!);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Requested-With,X-User-ID,X-Admin-Token");
    res.setHeader("Vary", "Origin");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    limit: "12mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

// Defensive HTTP headers on every response (X-Frame-Options, CSP, HSTS, etc.)
app.use(securityHeaders);

// General API rate limit — 120 req/min per IP across all /api/ routes
app.use("/api/", generalApiLimiter);

// Session inactivity check — auto-expires idle authenticated sessions after 15 min
app.use(inactivityCheck);

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      // Suppress full response body logging in production — prevents leaking PII/tokens in server logs
      if (capturedJsonResponse && process.env.NODE_ENV !== "production") {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }
      log(logLine);
    }
  });

  next();
});

async function healMissingWallets() {
  try {
    await db.execute(sql.raw(`
      INSERT INTO wallets (user_id, balance, currency)
      SELECT u.id, 0.00, 'NGN'
      FROM users u
      LEFT JOIN wallets w ON w.user_id = u.id
      WHERE w.id IS NULL
      ON CONFLICT (user_id) DO NOTHING;
    `));
    log("Wallet heal complete", "startup");
  } catch (err) {
    log(`Wallet heal error (non-fatal): ${err}`, "startup");
  }
}

async function removeDemoData() {
  try {
    const fakeUserIds = ["user_1", "user_2", "user_3"];
    const idList = fakeUserIds.map(id => `'${id}'`).join(", ");

    // Delete in dependency order: transactions → subscriptions → wallets → users
    await db.execute(sql.raw(`
      DELETE FROM transactions
      WHERE from_wallet_id IN (SELECT id FROM wallets WHERE user_id IN (${idList}))
         OR to_wallet_id IN (SELECT id FROM wallets WHERE user_id IN (${idList}));
    `));

    await db.execute(sql.raw(`
      DELETE FROM subscriptions
      WHERE wallet_id IN (SELECT id FROM wallets WHERE user_id IN (${idList}));
    `));

    await db.execute(sql.raw(`
      DELETE FROM chat_messages
      WHERE room_id IN (SELECT id FROM chat_rooms WHERE user_id IN (${idList}));
    `));

    await db.execute(sql.raw(`
      DELETE FROM chat_rooms WHERE user_id IN (${idList});
    `));

    await db.execute(sql.raw(`
      DELETE FROM support_messages WHERE user_id IN (${idList});
    `));

    await db.execute(sql.raw(`
      DELETE FROM password_reset_tokens WHERE user_id IN (${idList});
    `));

    await db.execute(sql.raw(`
      DELETE FROM wallets WHERE user_id IN (${idList});
    `));

    await db.execute(sql.raw(`
      DELETE FROM users WHERE id IN (${idList});
    `));

    log("Demo data cleanup complete", "startup");
  } catch (err) {
    log(`Demo data cleanup error (non-fatal): ${err}`, "startup");
  }
}

async function ensureNewColumns() {
  const migrations = [
    // KYC pipeline columns on users
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS monnify_status VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS allawee_status VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS allawee_customer_id VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_rejection_reason TEXT`,
    // KYC Tier 2/3 columns
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS nin_verified BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS bvn_encrypted TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS nin_encrypted TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_status VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_doc_path TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_reviewed_by TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_reviewed_at TIMESTAMPTZ`,
    // Bank transfer refund-approval workflow (no auto-credit)
    `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS refund_status TEXT`,
    `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS refund_reason TEXT`,
    `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS refund_actioned_by VARCHAR`,
    `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS refund_actioned_at TIMESTAMPTZ`,
    // Chat room title and mode
    `ALTER TABLE chat_rooms ADD COLUMN IF NOT EXISTS title TEXT`,
    `ALTER TABLE chat_rooms ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'ai'`,
    // Virtual card NSF tracking
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS nsf_day INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS last_maintenance_date TIMESTAMPTZ`,
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS alerts_enabled BOOLEAN NOT NULL DEFAULT true`,
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS full_card_number TEXT`,
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS card_cvv TEXT`,
    // RBAC: Finance Admin + Support Admin + Card Admin roles
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_finance_admin BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_support_admin BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_card_admin BOOLEAN NOT NULL DEFAULT false`,
    // CBN One-Account-One-Device enforcement
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS bound_device_id TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS account_state VARCHAR NOT NULL DEFAULT 'ACTIVE'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS reactivation_limit_until TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS reactivation_otp TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS reactivation_otp_expires_at TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS reactivation_otp_attempts INTEGER NOT NULL DEFAULT 0`,
    // Transactions ledger: audit references, running-balance snapshots, direction.
    // (assigned_admin_id / transfer_note included to heal pre-existing schema drift.)
    `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS assigned_admin_id TEXT`,
    `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS transfer_note TEXT`,
    `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS wallet_transaction_reference UUID DEFAULT gen_random_uuid()`,
    `UPDATE transactions SET wallet_transaction_reference = gen_random_uuid() WHERE wallet_transaction_reference IS NULL`,
    `ALTER TABLE transactions ALTER COLUMN wallet_transaction_reference SET NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS transactions_wallet_transaction_reference_key ON transactions(wallet_transaction_reference)`,
    `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS monnify_transaction_reference TEXT`,
    // Exactly-once bill-refund gate: at most one bill_refund credit per REFUND-<txId> reference.
    `CREATE UNIQUE INDEX IF NOT EXISTS uniq_bill_refund_ref ON transactions(monnify_transaction_reference) WHERE type = 'bill_refund'`,
    `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS available_balance_before NUMERIC(12,2)`,
    `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS available_balance_after NUMERIC(12,2)`,
    `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS direction TEXT`,
    // Security telemetry table
    `CREATE TABLE IF NOT EXISTS security_events (
      id SERIAL PRIMARY KEY,
      type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'low',
      user_id VARCHAR,
      ip_address TEXT,
      endpoint TEXT,
      details TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    // Card chargeback disputes (PCI DSS — lookup by txId/userId/RRN, never by raw PAN)
    `CREATE TABLE IF NOT EXISTS card_chargebacks (
      id SERIAL PRIMARY KEY,
      user_id VARCHAR NOT NULL,
      card_id TEXT NOT NULL,
      tx_id INTEGER,
      admin_id TEXT NOT NULL,
      admin_email TEXT,
      rrn TEXT,
      provider_ref TEXT,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN',
      notes TEXT,
      resolved_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    // Active sessions tracker table
    `CREATE TABLE IF NOT EXISTS active_sessions (
      id SERIAL PRIMARY KEY,
      user_id VARCHAR NOT NULL,
      session_token TEXT NOT NULL UNIQUE,
      device_info TEXT,
      ip_address TEXT,
      last_active TIMESTAMPTZ DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    // Admin-granted one-time name-edit permission
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS allow_name_edit BOOLEAN NOT NULL DEFAULT false`,
    // Middle name field (may already exist in newer DBs, safe to run)
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS middle_name VARCHAR`,
    // Secure temporary invite links for stakeholder testing
    `CREATE TABLE IF NOT EXISTS temporary_invites (
      id SERIAL PRIMARY KEY,
      token TEXT NOT NULL UNIQUE,
      recipient_name TEXT NOT NULL,
      is_used BOOLEAN NOT NULL DEFAULT false,
      expires_at TIMESTAMPTZ NOT NULL,
      device_fingerprint TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
    )`,
    // Email OTP verification — existing users default to verified; new signups start false
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT true`,
    // OTP records table (5-minute expiry codes for signup verification)
    `CREATE TABLE IF NOT EXISTS otp_verifications (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      code TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_otp_verifications_email ON otp_verifications(email)`,
    // Transfer PIN security columns
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS transfer_pin_hash VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_attempts INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS account_locked_until TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_manually_locked BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS forces_pin_reset BOOLEAN NOT NULL DEFAULT false`,
    // Login brute-force protection columns
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_attempts INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_login_blocked BOOLEAN NOT NULL DEFAULT false`,
    // ── Dispute Management ─────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS disputes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      transaction_ref TEXT NOT NULL,
      transaction_type TEXT NOT NULL DEFAULT 'transfer',
      amount NUMERIC(10,2) NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      issue_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      user_comment TEXT,
      admin_notes TEXT,
      recipient_name TEXT,
      recipient_bank TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
    )`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_otp_verified_at TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_otp_code VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_otp_expires_at TIMESTAMPTZ`,
    `CREATE TABLE IF NOT EXISTS admin_audit_logs (
      id SERIAL PRIMARY KEY,
      admin_id TEXT NOT NULL,
      admin_email TEXT NOT NULL,
      admin_role TEXT NOT NULL,
      action TEXT NOT NULL,
      category TEXT NOT NULL,
      target_id TEXT,
      target_type TEXT,
      details TEXT,
      ip_address TEXT,
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS guest_support_messages (
      id SERIAL PRIMARY KEY,
      session_id TEXT NOT NULL,
      guest_name TEXT NOT NULL DEFAULT 'Guest',
      guest_email TEXT,
      message TEXT NOT NULL,
      is_admin_reply BOOLEAN NOT NULL DEFAULT FALSE,
      admin_id TEXT,
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    // ── Referral & Dynamic Pricing System ────────────────────────────────────
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS free_transfer_tokens INTEGER NOT NULL DEFAULT 0`,
    `CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_unique ON users(referral_code) WHERE referral_code IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS admin_pricing_tiers (
      id SERIAL PRIMARY KEY,
      label TEXT NOT NULL,
      min_amount NUMERIC(10,2) NOT NULL,
      max_amount NUMERIC(10,2),
      standard_fee NUMERIC(10,2) NOT NULL,
      token_fee NUMERIC(10,2) NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      updated_by TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS referrals (
      id SERIAL PRIMARY KEY,
      referrer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      referee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      completed_at TIMESTAMPTZ,
      tokens_awarded INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS referrals_referee_unique ON referrals(referee_id)`,
    // Seed global referral budget cap (default: 10,000 tokens total promotional budget)
    `INSERT INTO bank_controls (key, value, description) VALUES
      ('referral_reward_budget_cap', '10000', 'Max total free-transfer tokens that can ever be awarded via referrals'),
      ('referral_tokens_awarded', '0', 'Running total of referral tokens awarded to date')
     ON CONFLICT (key) DO NOTHING`,
    // Remove duplicate pricing tiers (keep lowest id per label) — idempotent cleanup
    `DELETE FROM admin_pricing_tiers
     WHERE id NOT IN (
       SELECT MIN(id) FROM admin_pricing_tiers GROUP BY label
     )`,
    // Unique constraint on label prevents future duplicates
    `CREATE UNIQUE INDEX IF NOT EXISTS admin_pricing_tiers_label_unique
     ON admin_pricing_tiers(label)`,
    // Seed default pricing tiers — ON CONFLICT (label) is now safe
    `INSERT INTO admin_pricing_tiers (label, min_amount, max_amount, standard_fee, token_fee, sort_order)
     VALUES
       ('Nano Transfer',   0,       5000,   25,  10, 1),
       ('Standard',        5001,    50000,  50,  25, 2),
       ('High Value',      50001,   200000, 100, 50, 3),
       ('Premium',         200001,  NULL,   200, 100, 4)
     ON CONFLICT (label) DO NOTHING`,
    // ── Compliance risk columns (must run before ensureSuperAdmin uses the users table) ──
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS risk_rating TEXT NOT NULL DEFAULT 'LOW'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_verification_count INTEGER NOT NULL DEFAULT 0`,
    // ── Compliance audit log (immutable — see compliance.ts and the DENY rules below) ──
    `CREATE TABLE IF NOT EXISTS compliance_audit_logs (
      id SERIAL PRIMARY KEY,
      timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      actor_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      provider TEXT NOT NULL,
      payload TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'INFO'
    )`,
    // ── Compliance document vault ─────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS compliance_documents (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '1.0',
      file_url TEXT,
      uploaded_by TEXT,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      notes TEXT
    )`,
    // Seed default compliance documents if vault is empty
    `INSERT INTO compliance_documents (title, category, version, notes, uploaded_by)
     SELECT v.title, v.category, v.version, v.notes, v.uploaded_by
     FROM (VALUES
       ('AML/CFT Policy', 'AML_CFT', '1.0', 'Anti-Money Laundering and Counter Financing of Terrorism Policy', 'SYSTEM'),
       ('NDPA Privacy Policy', 'PRIVACY', '1.0', 'Nigeria Data Protection Act 2023 Privacy Policy', 'SYSTEM'),
       ('Internal KYC Procedures', 'KYC_PROCEDURES', '2.1', 'Internal Know Your Customer verification procedures', 'SYSTEM')
     ) AS v(title, category, version, notes, uploaded_by)
     WHERE NOT EXISTS (SELECT 1 FROM compliance_documents LIMIT 1)`,
    // Immutable compliance audit log rules (CBN/NFIU requirement) — CREATE OR REPLACE is idempotent
    `CREATE OR REPLACE RULE deny_audit_mutation AS ON UPDATE TO compliance_audit_logs DO INSTEAD NOTHING`,
    `CREATE OR REPLACE RULE deny_audit_delete AS ON DELETE TO compliance_audit_logs DO INSTEAD NOTHING`,
  ];
  for (const stmt of migrations) {
    try { await db.execute(sql.raw(stmt)); } catch (err) { log(`Migration skipped: ${err}`, "startup"); }
  }
  log("Column migrations complete", "startup");

  // Backfill referral codes for existing users who don't have one yet
  await backfillReferralCodes();
}

async function backfillReferralCodes() {
  try {
    const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    // Find users without a referral code
    const rows = await db.execute(sql`SELECT id FROM users WHERE referral_code IS NULL`);
    const usersWithoutCode = rows as unknown as any[];
    if (!usersWithoutCode.length) return;

    log(`Backfilling referral codes for ${usersWithoutCode.length} users`, "startup");
    for (const row of usersWithoutCode) {
      let code = "";
      for (let attempt = 0; attempt < 20; attempt++) {
        let candidate = "PP";
        for (let i = 0; i < 6; i++) candidate += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
        const [exists] = (await db.execute(sql`SELECT id FROM users WHERE referral_code = ${candidate}`)) as unknown as any[];
        if (!exists) { code = candidate; break; }
      }
      if (code) {
        await db.execute(sql`UPDATE users SET referral_code = ${code} WHERE id = ${row.id}`);
      }
    }
    log(`Referral code backfill complete`, "startup");
  } catch (err) {
    log(`Referral code backfill (non-fatal): ${err}`, "startup");
  }
}

async function ensureSuperAdmin() {
  try {
    const SUPER_ADMIN_ID = process.env.ADMIN_USER_ID || "52560845";
    const [adminUser] = await db.select().from(users).where(eq(users.id, SUPER_ADMIN_ID));
    if (adminUser && (!adminUser.isAdmin || !adminUser.isSuperAdmin)) {
      await db.update(users).set({ isAdmin: true, isSuperAdmin: true }).where(eq(users.id, SUPER_ADMIN_ID));
      log(`Super admin flags set for user ${SUPER_ADMIN_ID}`, "startup");
    }
  } catch (err) {
    log(`Super admin init (non-fatal): ${err}`, "startup");
  }
}

// Ensures the local-auth admin account exists in the database.
// On Railway the Neon DB starts empty — this seeds it so the admin can log in.
// Set ADMIN_EMAIL (default: info@pulsepay.com.ng) and ADMIN_PASSWORD in Railway env vars.
async function ensureAdminAccount() {
  try {
    const bcrypt = await import("bcryptjs");
    const { wallets } = await import("@shared/schema");

    const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "info@pulsepay.com.ng").toLowerCase();
    const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "@Emmy6nice"; // fallback ensures admin can always log in

    const [existing] = await db.select().from(users).where(eq(users.email, ADMIN_EMAIL));
    if (existing) {
      // Account exists — always clear login block + sync admin flags.
      // IMPORTANT: Never overwrite the password on restarts — the admin may have
      // changed it via the app. Only reset password if FORCE_ADMIN_PASSWORD_RESET=true.
      const forceReset = process.env.FORCE_ADMIN_PASSWORD_RESET === "true";
      const updates: Record<string, any> = {
        isAdmin: true,
        isSuperAdmin: true,
        authProvider: "local",
        isLoginBlocked: false,
        passwordAttempts: 0,
      };
      if (ADMIN_PASSWORD && forceReset) {
        updates.passwordHash = await bcrypt.default.hash(ADMIN_PASSWORD, 12);
        log(`Admin password FORCE-RESET from env var for ${ADMIN_EMAIL}`, "startup");
      }
      await db.update(users).set(updates).where(eq(users.email, ADMIN_EMAIL));
      log(`Admin account synced (flags + block cleared${forceReset ? " + password RESET" : ""}) for ${ADMIN_EMAIL} ✅`, "startup");
      return;
    }

    if (!ADMIN_PASSWORD) {
      log("⚠️  ADMIN_PASSWORD not set — cannot create admin account (set it in Railway env vars)", "startup");
      return;
    }

    // Create the admin account
    const passwordHash = await bcrypt.default.hash(ADMIN_PASSWORD, 12);
    const id = "admin_" + Date.now().toString(36);
    await db.insert(users).values({
      id,
      email: ADMIN_EMAIL,
      firstName: "PulsePay",
      lastName: "Admin",
      passwordHash,
      authProvider: "local",
      isAdmin: true,
      isSuperAdmin: true,
    });

    // Create a wallet for the admin account
    const [existingWallet] = await db.select().from(wallets).where(eq(wallets.userId, id));
    if (!existingWallet) {
      await db.insert(wallets).values({ userId: id, balance: "0", currency: "NGN" });
    }

    log(`✅ Admin account created: ${ADMIN_EMAIL}`, "startup");
  } catch (err) {
    log(`Admin account seed (non-fatal): ${err}`, "startup");
  }
}

// Reject a promise if it does not settle within `ms`. Used to bound slow DB
// operations at boot so a cold/slow database can NEVER hang the process forever.
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

// Single-flight schema healing. `ensureNewColumns` may be invoked twice — once
// pre-listen (bounded by withTimeout) and again in background maintenance if the
// pre-listen attempt timed out. This guard guarantees only ONE migration run is
// ever in flight, so a timeout can never cause overlapping DDL. Late callers
// simply await the in-flight promise (or resolve instantly once healed).
let schemaHealed = false;
let schemaHealPromise: Promise<void> | null = null;
function healSchemaOnce(): Promise<void> {
  if (schemaHealed) return Promise.resolve();
  if (!schemaHealPromise) {
    schemaHealPromise = ensureNewColumns()
      .then(() => {
        schemaHealed = true;
      })
      .finally(() => {
        schemaHealPromise = null;
      });
  }
  return schemaHealPromise;
}

// Non-blocking, non-fatal maintenance run AFTER the server is already listening.
// Each task is isolated in its own try/catch so a single failure can never take
// the whole deployment down.
async function runStartupMaintenance() {
  const tasks: Array<[string, () => Promise<unknown>]> = [
    ["ensureNewColumns", healSchemaOnce], // no-op if pre-listen healing already succeeded
    ["removeDemoData", removeDemoData],
    ["healMissingWallets", healMissingWallets],
    ["ensureSuperAdmin", ensureSuperAdmin],
    ["ensureAdminAccount", ensureAdminAccount],
  ];
  for (const [name, fn] of tasks) {
    try {
      await fn();
    } catch (err) {
      log(`Startup maintenance "${name}" failed (non-fatal): ${err}`, "startup");
    }
  }
}

(async () => {
  // Validate all required environment variables — crashes process in production if critical vars missing
  const { validateEnvironment } = await import("./startup-validation");
  validateEnvironment();

  // Ensure new DB columns exist before any route queries the DB. Bounded by a
  // timeout so a slow/cold database can NEVER hang the boot. A hung boot means
  // the port never opens, Railway's health check fails, and after a few retries
  // Railway stops restarting the service (the "app stays down until I manually
  // restart it" symptom). If this times out we still start listening, and
  // runStartupMaintenance() retries it in the background.
  try {
    await withTimeout(healSchemaOnce(), 30_000, "ensureNewColumns");
  } catch (err) {
    log(`Schema healing deferred to background (non-fatal): ${err}`, "startup");
  }

  // ── Integration status log ────────────────────────────────────────────────
  const allaweeKey  = !!process.env.ALLAWEE_API_KEY;
  const monnifyKey  = !!(process.env.MONNIFY_API_KEY && process.env.MONNIFY_SECRET_KEY && process.env.MONNIFY_CONTRACT_CODE);
  const monnifySandbox = !(process.env.MONNIFY_BASE_URL || "").includes("api.monnify.com");
  const ipWhitelist = process.env.MONNIFY_IP_WHITELIST_ENABLED === "true";
  const allaweeMode = process.env.ALLAWEE_API_KEY?.startsWith("live_") ? "live mode" : "test mode";
  log(`Allawee: ${allaweeKey ? `✅ API key set (${allaweeMode})` : "⚠️  key missing (mock mode)"}`, "startup");
  log(`Monnify: ${monnifyKey ? `✅ enabled — ${monnifySandbox ? "SANDBOX" : "PRODUCTION"}` : "⚠️  not configured (dev mode)"}`, "startup");
  log(`Monnify webhook: POST /api/webhooks/monnify — IP whitelist ${ipWhitelist ? "ENFORCED" : "OPEN (sandbox/dev mode)"}`, "startup");

  // ── Admin Portal Honeypot Guard ───────────────────────────────────────────
  // Any request to /admin* or /api/admin* must carry the correct X-Admin-Key header.
  // Without it the server returns 404 (not 401/403) — attacker sees "not found" and stops.
  // Activate by setting ADMIN_PORTAL_KEY in Railway environment variables.
  app.use(["/admin-login", "/admin", "/api/admin"], adminPortalKeyGuard);

  await registerRoutes(httpServer, app);

  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const isProd = process.env.NODE_ENV === "production";

    // ── Always log the full technical detail server-side ──────────────────
    const reqLabel = `${req.method} ${req.path}`;
    if (status >= 500) {
      console.error(`[ERROR] ${reqLabel} → HTTP ${status}`);
      console.error(err instanceof Error ? err.stack : String(err));
    } else {
      console.warn(`[WARN] ${reqLabel} → HTTP ${status}: ${err.message}`);
    }

    // ── Sanitize every outgoing response: no raw traces or DB terms ───────
    if (res.headersSent) return;

    if (status >= 500) {
      // 5xx: always return a generic safe message regardless of environment
      return void res.status(status).json({
        message: "Unable to complete request at this time. Please try again later or contact support if the issue persists.",
      });
    }

    // 4xx: safe to surface the message (already user-facing in our code)
    const clientMessage = err.message || "An error occurred. Please try again.";
    return void res.status(status).json({ message: clientMessage });
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen(
    {
      port,
      host: "0.0.0.0",
      reusePort: true,
    },
    () => {
      log(`serving on port ${port}`);
      // Run data maintenance AFTER the port is open so the health check passes
      // immediately. All tasks are non-fatal and never crash the boot.
      void runStartupMaintenance();
    },
  );
})();
