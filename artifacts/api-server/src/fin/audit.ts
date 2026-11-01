// Fin's audit trail for data reads and confirmed actions.
//
// `logSecurityEvent` stores `details` verbatim, so every Fin audit line goes through `safeDetail`,
// an allowlist of structural keys. New payload fields are not logged until added to the allowlist.
// Credentials (PIN, password, OTP, token) and card/identity numbers (PAN, CVV, BVN, NIN) are never
// logged. Amounts and cadences are omitted because the record's own table (for example
// `vault_auto_fund_config_versions`) already holds them.

import { logSecurityEvent } from "../securityTelemetry.js";
import type { SafeFinAction } from "./actionSafety.js";

/**
 * Keys permitted in an audit detail string.
 *
 * Structural identifiers and outcomes only. No `amount`, `limit`, `target`, `value`, `balance`,
 * credentials or identity numbers.
 */
const ALLOWED_DETAIL_KEYS = Object.freeze([
  "action",
  "actionId",
  "kind",
  "outcome",
  "reason",
  "recordId",
  "recordType",
  "vaultId",
  "scheduleId",
  "category",
  "frequency",
  "categories",
  "turn",
  "status",
] as const);

/** Substrings that disqualify a value outright, whatever key it arrived under. */
const FORBIDDEN_SUBSTRINGS = [
  "pin",
  "password",
  "passcode",
  "secret",
  "token",
  "otp",
  "cvv",
  "cvc",
  "pan",
  "bvn",
  "nin",
  "apikey",
  "api_key",
  "authorization",
  "bearer",
];

/**
 * Render an audit detail from an allowlisted subset of a record.
 *
 * Values are stringified and capped. A value with a long digit run or an "@" is dropped, since
 * account, card and phone numbers or emails can appear inside fields such as a subscription name.
 */
export function safeDetail(input: Record<string, unknown>): string {
  const parts: string[] = [];

  for (const key of ALLOWED_DETAIL_KEYS) {
    if (!(key in input)) continue;
    const raw = input[key];
    if (raw === null || raw === undefined) continue;

    const lowerKey = key.toLowerCase();
    if (FORBIDDEN_SUBSTRINGS.some((bad) => lowerKey.includes(bad))) continue;

    let value = Array.isArray(raw) ? raw.join(",") : String(raw);
    value = value.trim();
    if (!value) continue;

    const lowerValue = value.toLowerCase();
    if (FORBIDDEN_SUBSTRINGS.some((bad) => lowerValue.includes(bad))) continue;
    // 6+ consecutive digits: long enough to be an account, card, meter or phone number, short
    // enough that a record id or a year survives.
    if (/\d{6,}/.test(value)) continue;
    if (value.includes("@")) continue;

    parts.push(`${key}=${value.length > 64 ? `${value.slice(0, 64)}…` : value}`);
  }

  return parts.join(" ");
}

/** A Fin action was confirmed and carried out. */
export async function auditFinActionExecuted(params: {
  userId: string;
  ipAddress?: string | null;
  kind: SafeFinAction;
  actionId: string;
  recordId?: string | number | null;
  recordType?: string;
}): Promise<void> {
  await logSecurityEvent("fin_action_executed", {
    userId: params.userId,
    ipAddress: params.ipAddress ?? null,
    endpoint: "/api/fin/actions/:id/confirm",
    details: safeDetail({
      kind: params.kind,
      actionId: params.actionId,
      outcome: "executed",
      recordId: params.recordId ?? undefined,
      recordType: params.recordType,
    }),
  });
}

/**
 * A confirmed action failed.
 *
 * `reason` is a short code chosen by the caller, not the raw error message, which can carry a
 * balance or account number. It still goes through `safeDetail`.
 */
export async function auditFinActionFailed(params: {
  userId: string;
  ipAddress?: string | null;
  kind: string;
  actionId: string;
  reason: string;
}): Promise<void> {
  await logSecurityEvent("fin_action_failed", {
    userId: params.userId,
    ipAddress: params.ipAddress ?? null,
    endpoint: "/api/fin/actions/:id/confirm",
    details: safeDetail({
      kind: params.kind,
      actionId: params.actionId,
      outcome: "failed",
      reason: params.reason,
    }),
  });
}

/** An action kind outside the allowlist was submitted. Should be unreachable through the app. */
export async function auditFinActionForbidden(params: {
  userId: string;
  ipAddress?: string | null;
  kind: string;
  actionId?: string;
}): Promise<void> {
  await logSecurityEvent("fin_action_forbidden", {
    userId: params.userId,
    ipAddress: params.ipAddress ?? null,
    endpoint: "/api/fin/actions/:id/confirm",
    details: safeDetail({
      kind: params.kind,
      actionId: params.actionId,
      outcome: "refused",
      reason: "kind_not_allowlisted",
    }),
  });
}

/**
 * One line per chat turn naming the categories of financial data assembled.
 *
 * One event per turn rather than per query keeps the log small enough to read. No figures are
 * recorded.
 */
export async function auditFinDataAccess(params: {
  userId: string;
  ipAddress?: string | null;
  categories: readonly string[];
}): Promise<void> {
  if (!params.categories.length) return;
  await logSecurityEvent("fin_action_executed", {
    userId: params.userId,
    ipAddress: params.ipAddress ?? null,
    endpoint: "/api/ai/money-chat",
    details: safeDetail({
      action: "data_access",
      outcome: "read",
      categories: [...params.categories].sort(),
    }),
  });
}
