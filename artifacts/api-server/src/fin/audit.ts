// Fin's audit trail.
//
// Two things were unlogged before this. Fin's reads — a customer's whole financial picture assembled
// on every chat turn — left no trace at all. And its actions left none either, so a schedule a
// customer confirmed inside Fin was indistinguishable afterwards from one they set on the Vault
// screen.
//
// ## Why this module exists rather than calling logSecurityEvent directly
//
// `logSecurityEvent` stores `details` verbatim — it applies no redaction, by design, because it
// cannot know what a caller considers sensitive. Fin's call sites handle amounts, PINs arriving on
// confirm requests, account numbers in narrations and identity numbers in KYC-adjacent notes. Left
// to individual call sites, the question "is this safe to log" would be answered independently in
// each one, and the wrong answer only has to happen once.
//
// So every Fin audit line goes through `safeDetail` here, which is an ALLOWLIST: it accepts a fixed
// set of structural keys and drops everything else. A new field added to an action payload does not
// silently start being logged — it is ignored until somebody adds it to the allowlist deliberately.
//
// ## What is never logged, and why the reasons differ
//
// Credentials (PIN, password, OTP, token) must never be stored anywhere, ever. Card and identity
// numbers (PAN, CVV, BVN, NIN) are regulated data with their own handling rules and the audit log is
// not one of the places they are permitted. And the full action payload is excluded for a third
// reason: it is unnecessary. The financial specifics of a configuration change are already in that
// record's own table — `vault_auto_fund_config_versions` holds the exact amount and cadence, with
// its own history — so duplicating them here would spread the same sensitive data across more
// tables while adding nothing an investigator could not already read.
//
// What remains is what an audit actually needs: who, when, what kind of thing, against which
// record, and whether it worked.

import { logSecurityEvent } from "../securityTelemetry.js";
import type { SafeFinAction } from "./actionSafety.js";

/**
 * Keys permitted in an audit detail string.
 *
 * Structural identifiers and outcomes only. Deliberately absent: `amount`, `limit`, `target`,
 * `value`, `balance`, and anything resembling a credential or an identity number.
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
 * Values are stringified and capped, and any value containing a long digit run is dropped: an
 * account number, a card number or a phone number can arrive inside an otherwise innocent field
 * such as a subscription name, and the audit log is not where those belong.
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
 * `reason` is a short machine-ish code chosen by the caller, not the raw error message: an error
 * string can carry a balance, an account number or an internal detail, and none of those belong
 * here. It goes through `safeDetail` regardless.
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
 * One line per chat turn naming the CATEGORIES of financial data assembled.
 *
 * Deliberately one event per turn rather than one per query. Fin makes a dozen reads to answer a
 * question, and a per-query log would produce a volume nobody reads while making the table
 * expensive — an audit trail that is too noisy to inspect provides the appearance of oversight and
 * not the substance. Categories are enough to answer "what did Fin look at for this customer", and
 * no figures are recorded.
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
