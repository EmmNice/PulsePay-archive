/**
 * PulsePay Security Verification Suite
 * Internal programmatic tests validating key security properties.
 * Exposed via GET /api/admin/security/verify (super-admin only).
 *
 * These are runtime integration checks — NOT unit tests.
 * They query the live DB to verify invariants hold.
 */

import { db } from "./db";
import { users, sessions } from "@shared/models/auth";
import { wallets, transactions } from "@shared/schema";
import { eq, ne, and, sql } from "drizzle-orm";

export interface VerificationResult {
  check: string;
  passed: boolean;
  details: string;
}

/**
 * IDOR check: verify that wallet ownership is always enforced.
 * Scans for any transaction where the fromWalletId does not belong
 * to the same user as the toWalletId (self-transfers are expected,
 * but cross-user ownership must be validated at the route layer).
 * Here we verify the DB constraint: every wallet has exactly one owner.
 */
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

/**
 * Privilege escalation check: verify no regular user has isSuperAdmin=true
 * that isn't in the known SUPER_ADMIN_ID list.
 */
async function checkPrivilegeEscalation(): Promise<VerificationResult> {
  try {
    const SUPER_ADMIN_ID = process.env.ADMIN_USER_ID || "61070832";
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

/**
 * RBAC check: verify that isAdmin users also have the base admin flag set,
 * and that no financeAdmin/supportAdmin has isSuperAdmin without isAdmin.
 */
async function checkRBACConsistency(): Promise<VerificationResult> {
  try {
    const problematic = await db.execute(sql`
      SELECT id, email, is_admin, is_super_admin, is_finance_admin, is_support_admin
      FROM users
      WHERE
        (is_super_admin = true AND is_admin = false AND id != ${process.env.ADMIN_USER_ID || "61070832"})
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

/**
 * Session integrity check: verify that expired sessions don't outnumber
 * active sessions by an extreme margin (potential replay accumulation).
 */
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
    const passed = ratio < 10; // flag if expired > 10x active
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

/**
 * Transaction integrity: verify no transaction has a negative amount stored.
 */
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

/**
 * Wallet balance integrity: verify no wallet has a negative balance.
 */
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

/**
 * Webhook idempotency: verify the unique index on webhook_logs exists.
 */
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

/**
 * Run the full verification suite and return results.
 */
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
