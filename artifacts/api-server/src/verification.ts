import { db } from "./db";
import { users, sessions } from "@workspace/db";
import { wallets, transactions } from "@workspace/db";
import { eq, ne, and, sql } from "drizzle-orm";

export interface VerificationResult {
  check: string;
  passed: boolean;
  details: string;
}

async function checkIDORInvariant(): Promise<VerificationResult> {
  try {
    const result = await db.execute(sql`
      SELECT COUNT(*) as cnt
      FROM wallets w1
      JOIN wallets w2 ON w1.user_id = w2.user_id
      WHERE w1.id != w2.id
    `);
    const rows = result.rows as any[];
    const count = parseInt(rows[0]?.cnt ?? "0");
    return {
      check: "IDOR: one wallet per user",
      passed: count === 0,
      details: count === 0
        ? "Every user has exactly one wallet. No duplicate wallet ownership detected."
        : `WARN: ${count} users have multiple wallets — investigate immediately.`,
    };
  } catch (err: any) {
    return { check: "IDOR: one wallet per user", passed: false, details: `Error: ${err.message}` };
  }
}

async function checkPrivilegeEscalation(): Promise<VerificationResult> {
  try {
    const SUPER_ADMIN_ID = (process.env.ADMIN_USER_ID ?? "").trim();
    if (!SUPER_ADMIN_ID) {
      return {
        check: "Privilege escalation: super-admin count",
        passed: false,
        details: "ADMIN_USER_ID is not configured; no hardcoded account is trusted as super-admin.",
      };
    }
    const superAdmins = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.isSuperAdmin, true));

    const unexpected = superAdmins.filter(u => u.id !== SUPER_ADMIN_ID);
    return {
      check: "Privilege escalation: super-admin count",
      passed: unexpected.length === 0,
      details: unexpected.length === 0
        ? `Only the designated super-admin (${SUPER_ADMIN_ID}) has isSuperAdmin=true.`
        : `CRITICAL: ${unexpected.length} unexpected super-admin(s): ${unexpected.map(u => u.email ?? u.id).join(", ")}`,
    };
  } catch (err: any) {
    return { check: "Privilege escalation: super-admin count", passed: false, details: `Error: ${err.message}` };
  }
}

async function checkRBACConsistency(): Promise<VerificationResult> {
  try {
    const configuredSuperAdminId = (process.env.ADMIN_USER_ID ?? "").trim();
    const problematic = await db.execute(sql`
      SELECT id, email, is_admin, is_super_admin, is_finance_admin, is_support_admin
      FROM users
      WHERE
        (is_super_admin = true AND is_admin = false
          AND (${configuredSuperAdminId} = '' OR id != ${configuredSuperAdminId}))
        OR (is_finance_admin = true AND is_admin = false AND is_super_admin = false)
        OR (is_support_admin = true AND is_admin = false AND is_super_admin = false)
    `);
    const count = problematic.rows.length;
    return {
      check: "RBAC: role flag consistency",
      passed: count === 0,
      details: count === 0
        ? "All admin role flags are consistent. No orphaned RBAC assignments found."
        : `WARN: ${count} user(s) have inconsistent RBAC flags — review immediately.`,
    };
  } catch (err: any) {
    return { check: "RBAC: role flag consistency", passed: false, details: `Error: ${err.message}` };
  }
}

async function checkSessionIntegrity(): Promise<VerificationResult> {
  try {
    const result = await db.execute(sql`
      SELECT
        COUNT(*) FILTER (WHERE expire > NOW()) as active,
        COUNT(*) FILTER (WHERE expire <= NOW()) as expired
      FROM sessions
    `);
    const row = result.rows[0] as any;
    const active = parseInt(row?.active ?? "0");
    const expired = parseInt(row?.expired ?? "0");
    const ratio = active > 0 ? expired / active : expired;
    const passed = ratio < 10;
    return {
      check: "Session integrity: expired vs active ratio",
      passed,
      details: `Active sessions: ${active}, Expired (not yet purged): ${expired}. ${
        passed ? "Ratio is healthy." : "WARN: High ratio of expired sessions — consider purging."
      }`,
    };
  } catch (err: any) {
    return { check: "Session integrity: expired vs active ratio", passed: false, details: `Error: ${err.message}` };
  }
}

async function checkTransactionAmountIntegrity(): Promise<VerificationResult> {
  try {
    const result = await db.execute(sql`
      SELECT COUNT(*) as cnt FROM transactions WHERE CAST(amount AS numeric) < 0
    `);
    const count = parseInt((result.rows[0] as any)?.cnt ?? "0");
    return {
      check: "Transaction integrity: no negative amounts",
      passed: count === 0,
      details: count === 0
        ? "All transaction amounts are non-negative."
        : `CRITICAL: ${count} transaction(s) have negative amounts — investigate immediately.`,
    };
  } catch (err: any) {
    return { check: "Transaction integrity: no negative amounts", passed: false, details: `Error: ${err.message}` };
  }
}

async function checkWalletBalanceIntegrity(): Promise<VerificationResult> {
  try {
    const result = await db.execute(sql`
      SELECT COUNT(*) as cnt FROM wallets WHERE CAST(balance AS numeric) < 0
    `);
    const count = parseInt((result.rows[0] as any)?.cnt ?? "0");
    return {
      check: "Wallet balance integrity: no negative balances",
      passed: count === 0,
      details: count === 0
        ? "All wallet balances are non-negative."
        : `CRITICAL: ${count} wallet(s) have negative balances — investigate immediately.`,
    };
  } catch (err: any) {
    return { check: "Wallet balance integrity: no negative balances", passed: false, details: `Error: ${err.message}` };
  }
}

async function checkWebhookIdempotency(): Promise<VerificationResult> {
  try {
    const result = await db.execute(sql`
      SELECT indexname FROM pg_indexes
      WHERE tablename = 'webhook_logs' AND indexname = 'webhook_logs_provider_event_ref_idx'
    `);
    const exists = result.rows.length > 0;
    return {
      check: "Webhook idempotency: unique index exists",
      passed: exists,
      details: exists
        ? "Unique index webhook_logs_provider_event_ref_idx is present. Replay attacks blocked at DB level."
        : "CRITICAL: Unique index is missing — webhook replay protection is not active.",
    };
  } catch (err: any) {
    return { check: "Webhook idempotency: unique index exists", passed: false, details: `Error: ${err.message}` };
  }
}

export async function runVerificationSuite(): Promise<{
  passed: number;
  failed: number;
  results: VerificationResult[];
  runAt: string;
}> {
  const checks = await Promise.allSettled([
    checkIDORInvariant(),
    checkPrivilegeEscalation(),
    checkRBACConsistency(),
    checkSessionIntegrity(),
    checkTransactionAmountIntegrity(),
    checkWalletBalanceIntegrity(),
    checkWebhookIdempotency(),
  ]);

  const results = checks.map(c =>
    c.status === "fulfilled" ? c.value : { check: "unknown", passed: false, details: String((c as any).reason) }
  );

  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed).length;

  return { passed, failed, results, runAt: new Date().toISOString() };
}
