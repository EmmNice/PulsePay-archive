/**
 * Audit logging.
 *
 * WHAT THIS IS FOR: answering "who did that, and when" about the actions that move
 * money, change who can move it, or alter where it goes. Prompt §26 lists the set;
 * `AuditAction` below is that list as a closed union so a new privileged action
 * cannot be added without deciding whether it is auditable.
 *
 * SECRETS ARE REDACTED DEFENSIVELY, NOT BY CONVENTION
 *
 *   The obvious rule is "callers must not pass secrets". The obvious rule is also
 *   the one that gets broken, usually by someone passing a whole request body or a
 *   whole database row into `after` because it was convenient. By the time anyone
 *   notices, the secret is in a table that is deliberately never deleted and is
 *   read by support staff.
 *
 *   So `redactSecrets` walks the payload and replaces anything whose key looks like
 *   a credential or a national identifier. It is a safety net rather than a licence
 *   to be careless, and it is tested — including the nested case, which is how a
 *   secret actually arrives.
 */
import { sql } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import type { DataEnvironment } from "../config/env.js";

export type AuditActorType = "business_user" | "platform_staff" | "api_key" | "system";

/**
 * Auditable actions.
 *
 * Closed deliberately. A free-form string would let a new privileged action ship
 * without anyone deciding whether it belongs in the audit trail, which is exactly
 * the decision that should not be made by omission.
 */
export const AUDIT_ACTIONS = [
  // Authentication and session
  "auth.login_succeeded",
  "auth.login_failed",
  "auth.locked_out",
  "auth.logout",
  "auth.password_changed",
  "auth.password_reset_requested",
  "auth.session_revoked",
  // Second factor
  "mfa.enrolled",
  "mfa.verified",
  "mfa.failed",
  "mfa.replay_detected",
  "mfa.recovery_code_used",
  "mfa.reset",
  // Credentials
  "api_key.created",
  "api_key.revoked",
  "api_key.rejected_environment_mismatch",
  // Team
  "team.member_invited",
  "team.member_role_changed",
  "team.member_disabled",
  // Configuration
  "webhook.endpoint_created",
  "webhook.endpoint_updated",
  "webhook.endpoint_deleted",
  "bank_details.changed",
  // Onboarding
  "kyb.document_uploaded",
  "kyb.submitted_for_review",
  "kyb.approved",
  "kyb.rejected",
  "business.suspended",
  "business.live_enabled",
  // Money
  "payment.created",
  "refund.requested",
  "payout.requested",
  "payout.approved",
  "settlement.reconciled",

  // -----------------------------------------------------------------------
  // Platform staff and the admin console
  //
  // Separate names from the merchant equivalents above, deliberately.
  // `auth.login_succeeded` and `staff.login_succeeded` are different events with
  // different consequences, and collapsing them would make "show me every
  // privileged sign-in" an unanswerable question — which is the one question an
  // audit trail for a staff console exists to answer.
  // -----------------------------------------------------------------------
  "staff.login_succeeded",
  "staff.login_failed",
  "staff.locked_out",
  "staff.logout",
  "staff.mfa_enrolled",
  "staff.mfa_verified",
  "staff.mfa_failed",
  "staff.mfa_replay_detected",
  "staff.created",
  "staff.disabled",
  "staff.role_changed",
  "staff.session_revoked",

  // Merchant lifecycle, performed BY staff. `business.suspended` already exists
  // above and is reused; these are the actions it had no counterpart for.
  "merchant.restored",
  "merchant.activated",
  "merchant.risk_tier_changed",
  "merchant.verification_reviewed",

  // Operational resolution. None of these alter a financial figure — they record
  // that a human looked at an exception and decided what it was.
  "discrepancy.resolved",
  "unattributed_inflow.resolved",
  "webhook.delivery_retried",

  // Platform configuration
  "currency.enabled",
  "currency.disabled",
  "capability.enabled",
  "capability.disabled",
  "fee_rule.created",
  "fee_rule.ended",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditEntry {
  readonly businessId?: number | null;
  readonly environment?: DataEnvironment | null;
  readonly actorType: AuditActorType;
  /** Internal id or a staff identifier. Never a credential. */
  readonly actorId?: string | null;
  /** Display label, e.g. an email address, for reading the trail without joins. */
  readonly actorLabel?: string | null;
  readonly action: AuditAction;
  readonly targetType?: string | null;
  readonly targetId?: string | null;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
  readonly requestId?: string | null;
}

/**
 * Keys whose values must never be written to the audit trail.
 *
 * Matched on the key name rather than the value, because a value cannot be
 * recognised as a secret by looking at it. Covers credentials, card data and
 * national identifiers.
 */
const SENSITIVE_KEY_PATTERN =
  /(secret|password|passwd|token|hash|pepper|credential|api[_-]?key|bvn|nin|cvv|pan|card[_-]?number|private[_-]?key|authorization|cookie|otp|mfa)/i;

export const REDACTED = "[redacted]";

/**
 * Recursively replace sensitive values.
 *
 * Depth-limited: a cyclic or absurdly deep object should not be able to hang the
 * audit path, and an audit write must never be the thing that fails a request.
 */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map((entry) => redactSecrets(entry, depth + 1));
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return REDACTED;
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      output[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? REDACTED
        : redactSecrets(entry, depth + 1);
    }
    return output;
  }
  return value;
}

/**
 * Write an audit row.
 *
 * Uses the service scope: audit rows are written about a merchant rather than by
 * one, and some — a platform administrator suspending a business, a failed login
 * where no tenant is yet established — have no tenant context at all.
 *
 * Never throws. An audit write must not be able to fail the action it is
 * recording; a payment that succeeded and went unlogged is a reporting problem,
 * whereas a payment refused because logging failed is a customer-facing outage.
 * The failure is surfaced on stderr so it is visible rather than silent.
 */
export async function recordAudit(db: CollectDatabase, entry: AuditEntry): Promise<void> {
  try {
    await db.withService((scope) =>
      scope.tx.execute(sql`
        INSERT INTO collect.audit_logs
          (business_id, environment, actor_type, actor_id, actor_label, action,
           target_type, target_id, before, after, ip, user_agent, request_id)
        VALUES (
          ${entry.businessId ?? null},
          ${entry.environment ?? null}::collect.environment,
          ${entry.actorType}::collect.actor_type,
          ${entry.actorId ?? null},
          ${entry.actorLabel ?? null},
          ${entry.action},
          ${entry.targetType ?? null},
          ${entry.targetId ?? null},
          ${entry.before === undefined ? null : JSON.stringify(redactSecrets(entry.before))}::jsonb,
          ${entry.after === undefined ? null : JSON.stringify(redactSecrets(entry.after))}::jsonb,
          ${entry.ip ?? null}::inet,
          ${entry.userAgent ?? null},
          ${entry.requestId ?? null}
        )
      `),
    );
  } catch (error) {
    console.error(
      `[audit] failed to record ${entry.action}:`,
      error instanceof Error ? error.message : error,
    );
  }
}
