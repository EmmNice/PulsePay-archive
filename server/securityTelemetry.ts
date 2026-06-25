/**
 * PulsePay Security Telemetry
 * Logs security-relevant events to the security_events table.
 * All calls are non-blocking — telemetry must never crash the app.
 */

import { db } from "./db";
import { securityEvents } from "@shared/schema";

export type SecurityEventType =
  | "failed_login"
  | "login_blocked"
  | "unauthorized_access"
  | "forbidden_access"
  | "webhook_signature_fail"
  | "webhook_replay_attempt"
  | "api_abuse"
  | "admin_suspicious"
  | "admin_forbidden"
  | "privilege_escalation"
  | "session_expired"
  | "idor_attempt"
  | "password_policy_violation"
  | "session_revoked";

export type Severity = "low" | "medium" | "high" | "critical";

export const SEVERITY_MAP: Record<SecurityEventType, Severity> = {
  failed_login: "low",
  login_blocked: "high",
  unauthorized_access: "medium",
  forbidden_access: "medium",
  webhook_signature_fail: "high",
  webhook_replay_attempt: "high",
  api_abuse: "high",
  admin_suspicious: "critical",
  admin_forbidden: "critical",
  privilege_escalation: "critical",
  session_expired: "low",
  idor_attempt: "critical",
  password_policy_violation: "low",
  session_revoked: "low",
};

export async function logSecurityEvent(
  type: SecurityEventType,
  options: {
    severity?: Severity;
    userId?: string | null;
    ipAddress?: string | null;
    details?: string;
    endpoint?: string;
  } = {}
): Promise<void> {
  try {
    await db.insert(securityEvents).values({
      type,
      severity: options.severity ?? SEVERITY_MAP[type] ?? "low",
      userId: options.userId ?? null,
      ipAddress: options.ipAddress ?? null,
      details: options.details ?? null,
      endpoint: options.endpoint ?? null,
    });
  } catch (err) {
    console.error("[SecurityTelemetry] Failed to log event:", err);
  }
}

export function getClientIp(req: any): string {
  const forwarded = req.headers["x-forwarded-for"] as string | undefined;
  return forwarded?.split(",")[0]?.trim() ?? req.ip ?? "unknown";
}
