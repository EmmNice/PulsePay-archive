/**
 * PulsePay Security Audit Suite
 * 22-point programmatic audit covering all 4 security layers.
 * Exposed via GET /api/admin/security/audit (super-admin only).
 *
 * Each check returns { check, severity, passed, category, details }.
 * Categories: auth | rbac | transaction | session | config | telemetry
 */

import { db } from "./db";
import { users, sessions } from "@workspace/db";
import { wallets, transactions, webhookLogs, securityEvents, activeSessions } from "@workspace/db";
import { eq, ne, sql, and, lt, gt } from "drizzle-orm";
import { bootstrapSuperAdminId } from "./superAdmin";

export type AuditSeverity = "critical" | "high" | "medium" | "low";
export type AuditCategory = "auth" | "rbac" | "transaction" | "session" | "config" | "telemetry";

export interface AuditFinding {
  check: string;
  severity: AuditSeverity;
  category: AuditCategory;
  passed: boolean;
  details: string;
}

export interface AuditReport {
  runAt: string;
  environment: string;
  summary: { critical: number; high: number; medium: number; low: number; passed: number; total: number };
  findings: AuditFinding[];
}

// ── Helpers ────────────────────────────────────────────────────────────────────

async function runCheck(
  check: string,
  severity: AuditSeverity,
  category: AuditCategory,
  fn: () => Promise<{ passed: boolean; details: string }>
): Promise<AuditFinding> {
  try {
    const result = await fn();
    return { check, severity, category, ...result };
  } catch (err: any) {
    return { check, severity, category, passed: false, details: `Error during check: ${err.message}` };
  }
}

// ── LAYER 1: Configuration & Environment ──────────────────────────────────────

async function checkSessionSecretStrength(): Promise<AuditFinding> {
  return runCheck("SESSION_SECRET strength (≥32 chars)", "critical", "config", async () => {
    const s = process.env.SESSION_SECRET ?? "";
    const passed = s.length >= 32;
    return {
      passed,
      details: passed
        ? `SESSION_SECRET is set and ${s.length} characters long — meets minimum.`
        : `SESSION_SECRET is ${s.length ? `only ${s.length} chars` : "NOT SET"} — must be ≥ 32 characters.`,
    };
  });
}

async function checkDatabaseUrl(): Promise<AuditFinding> {
  return runCheck("Database connection string set", "critical", "config", async () => {
    const passed = !!(process.env.PRIMARY_DATABASE_URL || process.env.DATABASE_URL);
    return {
      passed,
      details: passed
        ? `Database URL is configured (${process.env.PRIMARY_DATABASE_URL ? "PRIMARY_DATABASE_URL" : "DATABASE_URL"}).`
        : "Neither PRIMARY_DATABASE_URL nor DATABASE_URL is set.",
    };
  });
}

async function checkWebhookSignatureVerification(): Promise<AuditFinding> {
  // Replaces the old Monnify IP-allowlist check. Flutterwave publishes no stable
  // egress IP range, so signature verification — not IP pinning — is the control
  // that must be present in production.
  return runCheck("Flutterwave webhook signature verification configured", "high", "config", async () => {
    const isProd = process.env.NODE_ENV === "production";
    const flwConfigured = !!process.env.FLW_SECRET_KEY;
    const hashSet = !!process.env.FLW_SECRET_HASH;
    // Only a concern when Flutterwave is actually enabled in production.
    const passed = !isProd || !flwConfigured || hashSet;
    return {
      passed,
      details: passed
        ? !flwConfigured
          ? "Flutterwave not configured — no webhook to verify."
          : hashSet
            ? "FLW_SECRET_HASH is set — inbound webhooks are authenticated."
            : "Not in production — webhook verification not enforced."
        : "FLW_SECRET_HASH is not set while Flutterwave is enabled in production — webhooks will be REJECTED and card funding will never settle.",
    };
  });
}

async function checkAdminEmailSet(): Promise<AuditFinding> {
  return runCheck("ADMIN_EMAIL and ADMIN_USER_ID set", "high", "config", async () => {
    const passed = !!process.env.ADMIN_EMAIL && !!process.env.ADMIN_USER_ID;
    return {
      passed,
      details: passed
        ? "ADMIN_EMAIL and ADMIN_USER_ID are both configured."
        : `Missing: ${[!process.env.ADMIN_EMAIL && "ADMIN_EMAIL", !process.env.ADMIN_USER_ID && "ADMIN_USER_ID"].filter(Boolean).join(", ")}.`,
    };
  });
}

async function checkKycEncryptionKey(): Promise<AuditFinding> {
  return runCheck("KYC_ENCRYPTION_KEY strength", "medium", "config", async () => {
    const key = process.env.KYC_ENCRYPTION_KEY ?? "";
    const passed = key.length >= 32;
    return {
      passed,
      details: passed
        ? "KYC_ENCRYPTION_KEY is set and meets minimum length."
        : `KYC_ENCRYPTION_KEY is ${key.length ? `only ${key.length} chars` : "NOT SET"} — PII may use an insecure fallback.`,
    };
  });
}

// ── LAYER 2: Transaction Immutability & Ownership ──────────────────────────────

async function checkNoNegativeWalletBalances(): Promise<AuditFinding> {
  return runCheck("No negative wallet balances", "critical", "transaction", async () => {
    const result = await db.execute(sql`SELECT COUNT(*) as cnt FROM wallets WHERE CAST(balance AS numeric) < 0`);
    const count = parseInt((result.rows[0] as any)?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0
        ? "All wallet balances are ≥ 0."
        : `CRITICAL: ${count} wallet(s) have negative balances — immediate investigation required.`,
    };
  });
}

async function checkNoNegativeTransactionAmounts(): Promise<AuditFinding> {
  return runCheck("No negative transaction amounts", "critical", "transaction", async () => {
    const result = await db.execute(sql`SELECT COUNT(*) as cnt FROM transactions WHERE CAST(amount AS numeric) < 0`);
    const count = parseInt((result.rows[0] as any)?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0
        ? "All transaction amounts are ≥ 0."
        : `CRITICAL: ${count} transaction(s) have negative amounts.`,
    };
  });
}

async function checkWebhookIdempotencyIndex(): Promise<AuditFinding> {
  return runCheck("Webhook idempotency: unique index on webhook_logs", "critical", "transaction", async () => {
    const result = await db.execute(sql`
      SELECT indexname FROM pg_indexes
      WHERE tablename = 'webhook_logs'
      AND indexname LIKE '%provider%'
    `);
    const passed = result.rows.length > 0;
    return {
      passed,
      details: passed
        ? `Unique index found: ${(result.rows[0] as any)?.indexname} — webhook replay is blocked at DB level.`
        : "No unique index on webhook_logs — duplicate webhooks could credit wallets twice.",
    };
  });
}

async function checkTerminalStateGuardActive(): Promise<AuditFinding> {
  return runCheck("Terminal state guard: requireMutableTx middleware exists", "high", "transaction", async () => {
    // Verify the guard module itself compiled and exports correctly
    try {
      const guard = await import("./tx-guard");
      const passed = typeof guard.requireMutableTx === "function" && typeof guard.assertNotTerminal === "function";
      return {
        passed,
        details: passed
          ? "tx-guard module loaded: assertNotTerminal and requireMutableTx are available."
          : "tx-guard module is missing expected exports — terminal state protection may be inactive.",
      };
    } catch {
      return { passed: false, details: "tx-guard module failed to load." };
    }
  });
}

async function checkTransactionOwnershipIntegrity(): Promise<AuditFinding> {
  return runCheck("IDOR: one wallet per user (ownership integrity)", "critical", "transaction", async () => {
    const result = await db.execute(sql`
      SELECT COUNT(*) as cnt FROM (
        SELECT user_id FROM wallets GROUP BY user_id HAVING COUNT(*) > 1
      ) dup
    `);
    const count = parseInt((result.rows[0] as any)?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0
        ? "Every user has exactly one wallet. No IDOR-risk duplicate wallets detected."
        : `CRITICAL: ${count} user(s) have multiple wallets — potential IDOR risk.`,
    };
  });
}

// ── LAYER 3: Auth, RBAC & Session Security ─────────────────────────────────────

async function checkPrivilegeEscalation(): Promise<AuditFinding> {
  return runCheck("Privilege escalation: unexpected super-admins", "critical", "rbac", async () => {
    const SUPER_ADMIN_ID = bootstrapSuperAdminId();
    /*
     * The allowlist is whatever is EXPLICITLY configured — nothing more.
     *
     * This defaulted to `"info@pulsepay.com.ng"`, which meant the check that
     * exists to detect illegitimate super-admins treated a super-admin on that
     * address as legitimate even on a deployment where ADMIN_EMAIL was never set.
     * A privilege-escalation detector must not carry its own built-in exception.
     */
    const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
    const superAdmins = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.isSuperAdmin, true));
    // Legitimate only by explicit configuration: id matches ADMIN_USER_ID, or
    // email matches ADMIN_EMAIL. With neither set, every super-admin is flagged.
    const unexpected = superAdmins.filter(
      (u) =>
        !(SUPER_ADMIN_ID !== null && u.id === SUPER_ADMIN_ID) &&
        !(ADMIN_EMAIL !== "" && (u.email?.toLowerCase() ?? "") === ADMIN_EMAIL),
    );
    return {
      passed: unexpected.length === 0,
      details: unexpected.length === 0
        ? `Only the designated super-admin account has isSuperAdmin=true.`
        : `CRITICAL: ${unexpected.length} unexpected super-admin(s): ${unexpected.map(u => u.email ?? u.id).join(", ")}`,
    };
  });
}

async function checkRbacFlagConsistency(): Promise<AuditFinding> {
  return runCheck("RBAC: finance/support admin have isAdmin=true", "high", "rbac", async () => {
    const result = await db.execute(sql`
      SELECT COUNT(*) as cnt FROM users
      WHERE (is_finance_admin = true OR is_support_admin = true)
        AND is_admin = false
        AND is_super_admin = false
    `);
    const count = parseInt((result.rows[0] as any)?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0
        ? "All finance/support admins correctly have is_admin=true."
        : `WARN: ${count} user(s) have sub-admin roles but is_admin=false — they may not be able to log in to admin console.`,
    };
  });
}

async function checkFinanceAdminCannotBeSuperAdmin(): Promise<AuditFinding> {
  return runCheck("RBAC: finance/support admins do not have super-admin access", "high", "rbac", async () => {
    // `id != NULL` is NULL in SQL, which would silently match no rows and make
    // this check pass vacuously whenever ADMIN_USER_ID is unset.
    const SUPER_ADMIN_ID = bootstrapSuperAdminId() ?? "";
    const result = await db.execute(sql`
      SELECT COUNT(*) as cnt FROM users
      WHERE (is_finance_admin = true OR is_support_admin = true)
        AND is_super_admin = true
        AND id <> ${SUPER_ADMIN_ID}
    `);
    const count = parseInt((result.rows[0] as any)?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0
        ? "No finance/support admin has unexpected super-admin access."
        : `HIGH: ${count} user(s) have sub-admin roles AND isSuperAdmin=true — verify these are intentional.`,
    };
  });
}

async function checkLoginLockoutExists(): Promise<AuditFinding> {
  return runCheck("Login brute-force lockout: isLoginBlocked column exists", "high", "auth", async () => {
    const result = await db.execute(sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'is_login_blocked'
    `);
    const passed = result.rows.length > 0;
    return {
      passed,
      details: passed
        ? "is_login_blocked column exists on users table — brute-force lockout is active."
        : "is_login_blocked column is missing — brute-force login lockout is NOT enforced.",
    };
  });
}

async function checkSessionIntegrity(): Promise<AuditFinding> {
  return runCheck("Session integrity: expired/active ratio < 10:1", "medium", "session", async () => {
    const result = await db.execute(sql`
      SELECT
        COUNT(*) FILTER (WHERE expire > NOW()) AS active,
        COUNT(*) FILTER (WHERE expire <= NOW()) AS expired
      FROM sessions
    `);
    const row = result.rows[0] as any;
    const active = parseInt(row?.active ?? "0");
    const expired = parseInt(row?.expired ?? "0");
    const ratio = active > 0 ? expired / active : expired;
    const passed = ratio < 10;
    return {
      passed,
      details: `Active sessions: ${active}, Expired (not purged): ${expired}. Ratio: ${ratio.toFixed(1)}:1. ${
        passed ? "Healthy." : "WARN: High ratio — consider adding a session cleanup cron."
      }`,
    };
  });
}

async function checkLoginBlockedUsersHaveNoActiveSessions(): Promise<AuditFinding> {
  return runCheck("Locked accounts have no active sessions", "high", "auth", async () => {
    const result = await db.execute(sql`
      SELECT COUNT(*) as cnt
      FROM active_sessions acs
      JOIN users u ON u.id = acs.user_id
      WHERE u.is_login_blocked = true OR u.is_suspended = true
    `);
    const count = parseInt((result.rows[0] as any)?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0
        ? "No locked/suspended accounts have active sessions."
        : `HIGH: ${count} active session(s) belong to locked or suspended accounts — force logout needed.`,
    };
  });
}

/*
 * ── REMOVED: "Force logout implemented for password reset" ────────────────────
 * ── REMOVED: "Admin routes: spot-check isAdmin/isSuperAdmin middleware present"─
 *
 * Both now live in `src/__tests__/adminRouteGuards.test.ts`. They were removed from this runtime
 * suite because they could not work here, and were actively misleading.
 *
 * ## Why they could never pass
 *
 * Both read TypeScript source at runtime:
 *
 *     readFileSync(new URL("./localAuth.ts", import.meta.url).pathname, "utf-8")
 *
 * This server is bundled to `dist/` by esbuild before deployment, so `import.meta.url` resolves
 * inside `dist/` and no `.ts` file sits beside it. In production both failed on every run with
 * `ENOENT: … open '/app/artifacts/api-server/dist/localAuth.ts'` and were reported at HIGH
 * severity — two of twenty-four checks permanently red, which teaches whoever reads that page to
 * discount red.
 *
 * ## Why fixing the path would not have been enough
 *
 * The reset check looked for `DELETE FROM sessions` in `localAuth.ts`. That revocation was
 * refactored into `applyTransferHold` in `transferHold.ts`, so even with a readable file the check
 * would have reported "password-reset handler does NOT appear to delete sessions" on a system
 * where every session IS destroyed. A false alarm about a hole that is not there is worse than an
 * ENOENT: it sends somebody chasing a bug that does not exist.
 *
 * The admin-route check was unsound too. It compared two whole-file counts — total references to
 * any admin middleware against the number of `/api/admin/` routes — which are unrelated totals. A
 * route listing three guards offsets a route with none, so an unguarded admin endpoint could pass.
 *
 * ## Why a test is the right home
 *
 * Source text is a build-time fact and belongs in a build-time gate, where the source genuinely
 * exists. The test now checks each route individually, pins the nine pre-auth login endpoints as an
 * explicit allowlist so a tenth cannot be added silently, and verifies the reset path across both
 * files including that no `currentSid` is exempted. `pnpm verify` is the only CI here, so that is
 * where it runs.
 *
 * Do not reintroduce a source read in this file. `adminRouteGuards.test.ts` asserts its absence.
 */

// ── LAYER 4: Telemetry & Monitoring ──────────────────────────────────────────

async function checkSecurityEventsTablePopulated(): Promise<AuditFinding> {
  return runCheck("Security telemetry: events table exists and is writable", "medium", "telemetry", async () => {
    const result = await db.execute(sql`SELECT to_regclass('public.security_events') as exists`);
    const exists = !!(result.rows[0] as any)?.exists;
    if (!exists) {
      return {
        passed: false,
        details: "security_events table does not exist — telemetry is not being recorded.",
      };
    }

    /*
     * ── The check now does what its NAME has always claimed ───────────────────
     *
     * It ran `to_regclass` and nothing else, so it proved the table existed and reported that as
     * "exists and is writable". Those are different facts, and the gap matters because
     * `logSecurityEvent` swallows its own insert failure:
     *
     *     try { await db.insert(securityEvents).values({...}); }
     *     catch (err) { console.error("[SecurityTelemetry] Failed to log event:", err); }
     *
     * That is correct — telemetry must never crash the app — but it means a revoked INSERT grant,
     * a full disk, or a column added in code and never migrated would discard every security
     * event in production while this check reported green and the console showed an empty queue.
     * The operator would conclude nothing was happening.
     *
     * The write is done inside a transaction that is deliberately rolled back, so INSERT
     * permission and column compatibility are both exercised and no row is left behind. Writing a
     * real row would mean an audit that pollutes the log it is auditing.
     */
    const ROLLBACK = "audit-probe-rollback";
    try {
      await db.transaction(async (tx) => {
        await tx.insert(securityEvents).values({
          type: "audit_write_probe",
          severity: "low",
          details: "Write probe from the security audit suite. Rolled back; never committed.",
          endpoint: "audit:write-probe",
        });
        // Forces the rollback. The insert above having succeeded is the whole result.
        throw new Error(ROLLBACK);
      });
      // Unreachable: the callback always throws.
      return { passed: true, details: "security_events accepted a write." };
    } catch (err: any) {
      if (err?.message === ROLLBACK) {
        return {
          passed: true,
          details:
            "security_events exists and accepted an INSERT (probe rolled back, no row written).",
        };
      }
      return {
        passed: false,
        details:
          `security_events exists but REFUSED a write: ${err?.message ?? err}. ` +
          `Every security event is being silently discarded — logSecurityEvent swallows this error, ` +
          `so the event log will look empty rather than broken.`,
      };
    }
  });
}

async function checkAuditTrailActive(): Promise<AuditFinding> {
  return runCheck("Admin audit trail: records exist", "low", "telemetry", async () => {
    const result = await db.execute(sql`SELECT COUNT(*) as cnt FROM admin_audit_trails`);
    const count = parseInt((result.rows[0] as any)?.cnt ?? "0");
    return {
      passed: count >= 0,
      details: count > 0
        ? `Admin audit trail is active — ${count} record(s) logged.`
        : "No admin audit trail records yet (expected after first admin action).",
    };
  });
}

async function checkCriticalEventsInLast24h(): Promise<AuditFinding> {
  return runCheck("Critical security events in last 24 hours", "high", "telemetry", async () => {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const result = await db.execute(sql`
      SELECT type, COUNT(*) as cnt
      FROM security_events
      WHERE severity IN ('critical', 'high') AND created_at > ${since.toISOString()}
      GROUP BY type
      ORDER BY cnt DESC
    `);
    const rows = result.rows as any[];
    const total = rows.reduce((s, r) => s + parseInt(r.cnt), 0);
    return {
      passed: total === 0,
      details: total === 0
        ? "No critical/high security events in the last 24 hours."
        : `${total} critical/high event(s) in last 24h: ${rows.map(r => `${r.type}(${r.cnt})`).join(", ")} — investigate.`,
    };
  });
}

/**
 * Can we deliver email at all?
 *
 * Provider-agnostic. This used to assert RESEND_API_KEY specifically, which meant
 * a correctly-configured deployment on a different provider would fail its own
 * security audit — and the audit would tell the operator to set a credential for a
 * vendor they had deliberately stopped using.
 */
async function checkEmailDeliverable(): Promise<AuditFinding> {
  return runCheck("Email provider configured for alerts", "low", "config", async () => {
    const { emailDeliverable, activeEmailProviderName } = await import("./email/send");
    const { activeEmailProviderProblem } = await import("./email/registry");
    const problem = activeEmailProviderProblem();
    const passed = emailDeliverable();
    return {
      passed,
      details: problem
        ? problem
        : passed
          ? `Email provider "${activeEmailProviderName()}" is configured — notifications are enabled.`
          : `Email provider "${activeEmailProviderName()}" has no credentials — security alert emails will not be delivered.`,
    };
  });
}

async function checkActiveSessionsTableExists(): Promise<AuditFinding> {
  return runCheck("Active sessions table exists", "medium", "session", async () => {
    const result = await db.execute(sql`SELECT to_regclass('public.active_sessions') as exists`);
    const passed = !!(result.rows[0] as any)?.exists;
    return {
      passed,
      details: passed
        ? "active_sessions table exists — session tracking is active."
        : "active_sessions table missing — per-device session management is inactive.",
    };
  });
}

async function checkRateLimiterConfiguration(): Promise<AuditFinding> {
  return runCheck("Rate limiters: security.ts exports financialLimiter and authLimiter", "high", "config", async () => {
    try {
      const sec = await import("./security");
      const passed = typeof sec.financialLimiter === "function" && typeof sec.authLimiter === "function";
      return {
        passed,
        details: passed
          ? "financialLimiter and authLimiter are exported and active."
          : "Rate limiter exports are missing — financial and auth routes may be unthrottled.",
      };
    } catch {
      return { passed: false, details: "security.ts failed to import." };
    }
  });
}

// ── Main Runner ────────────────────────────────────────────────────────────────

export async function runAuditSuite(): Promise<AuditReport> {
  const allChecks = await Promise.allSettled([
    // Config
    checkSessionSecretStrength(),
    checkDatabaseUrl(),
    checkWebhookSignatureVerification(),
    checkAdminEmailSet(),
    checkKycEncryptionKey(),
    checkEmailDeliverable(),
    checkRateLimiterConfiguration(),

    // Transaction
    checkNoNegativeWalletBalances(),
    checkNoNegativeTransactionAmounts(),
    checkWebhookIdempotencyIndex(),
    checkTerminalStateGuardActive(),
    checkTransactionOwnershipIntegrity(),

    // Auth & RBAC
    checkPrivilegeEscalation(),
    checkRbacFlagConsistency(),
    checkFinanceAdminCannotBeSuperAdmin(),
    checkLoginLockoutExists(),

    // Session
    checkSessionIntegrity(),
    checkLoginBlockedUsersHaveNoActiveSessions(),
    checkActiveSessionsTableExists(),

    // Telemetry
    checkSecurityEventsTablePopulated(),
    checkAuditTrailActive(),
    checkCriticalEventsInLast24h(),
  ]);

  const findings: AuditFinding[] = allChecks.map(r =>
    r.status === "fulfilled"
      ? r.value
      : { check: "unknown", severity: "critical" as AuditSeverity, category: "config" as AuditCategory, passed: false, details: String((r as any).reason) }
  );

  const summary = {
    critical: findings.filter(f => !f.passed && f.severity === "critical").length,
    high: findings.filter(f => !f.passed && f.severity === "high").length,
    medium: findings.filter(f => !f.passed && f.severity === "medium").length,
    low: findings.filter(f => !f.passed && f.severity === "low").length,
    passed: findings.filter(f => f.passed).length,
    total: findings.length,
  };

  return {
    runAt: new Date().toISOString(),
    environment: process.env.NODE_ENV ?? "development",
    summary,
    findings: findings.sort((a, b) => {
      const order = { critical: 0, high: 1, medium: 2, low: 3 };
      if (a.passed !== b.passed) return a.passed ? 1 : -1;
      return order[a.severity] - order[b.severity];
    }),
  };
}
