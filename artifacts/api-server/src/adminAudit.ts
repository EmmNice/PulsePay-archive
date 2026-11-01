import crypto from "crypto";

import { adminAuditLogs } from "@workspace/db";
import type { Request, Response, NextFunction } from "express";

import { db } from "./db.js";

export type AuditCategory =
  | "USERS"
  | "TRANSACTIONS"
  | "CONTROLS"
  | "SECURITY"
  | "CHAT"
  | "CARDS"
  | "NOTIFICATIONS"
  | "KYC"
  | "COMPLIANCE"
  | "REFERRALS"
  | "SUPPORT"
  | "ADMIN";

const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

const AUDITED_READ_PATTERNS: readonly RegExp[] = [
  /^\/users\/[^/]+\/details/,
  /^\/users\/[^/]+\/cards/,
  /^\/users\/[^/]+\/card-transactions/,
  /^\/customers\/search/,
  /^\/customers\/[^/]+\/profile/,
  /^\/compliance\//,
  /^\/card-support\/search/,
  /^\/referrals\/search/,
  /^\/fraud\/users\//,
  /^\/export/,
  /^\/business\/verifications/,
  /^\/audit-log/,
  /^\/security\/audit/,
  /^\/identity\//,
];

const EXCLUDED_PATTERNS: readonly RegExp[] = [/^\/otp\/(send|verify)$/, /^\/audit-log\/client$/];

const REDACTED_KEYS = [
  "password",
  "newpassword",
  "currentpassword",
  "pin",
  "newpin",
  "transferpin",
  "otp",
  "code",
  "token",
  "secret",
  "cvv",
  "cardnumber",
  "providercardid",
  "pan",
  "bvn",
  "nin",
  "identitynumber",
  "capturetoken",
  "challengetoken",
  "signature",
];

const REDACTED = "[redacted]";

export function redactSensitiveAuditString(value: string): string {
  return value
    .replace(/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/gi, REDACTED)
    .replace(/\b(?:\d[\s().\/-]*){7,19}\b/g, (candidate) =>
      candidate.replace(/\D/g, "").length >= 7 ? REDACTED : candidate,
    );
}

export function redactAuditDetails(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (value === null || value === undefined) return value;

  if (typeof value === "string") {
    const bounded = value.length > 512 ? `${value.slice(0, 512)}…[${value.length} chars]` : value;
    return redactSensitiveAuditString(bounded);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;

  if (Array.isArray(value)) {
    const capped = value.slice(0, 50).map((v) => redactAuditDetails(v, depth + 1));
    return value.length > 50 ? [...capped, `…${value.length - 50} more`] : capped;
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = REDACTED_KEYS.includes(key.toLowerCase().replace(/[_-]/g, ""))
        ? REDACTED
        : redactAuditDetails(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function adminRelativePath(originalUrl: string): string {
  const path = originalUrl.split("?")[0] ?? "";
  const at = path.indexOf("/api/admin");
  return at === -1 ? path : path.slice(at + "/api/admin".length) || "/";
}

export function shouldAudit(method: string, relativePath: string): boolean {
  if (EXCLUDED_PATTERNS.some((p) => p.test(relativePath))) return false;
  if (MUTATING_METHODS.has(method.toUpperCase())) return true;
  if (method.toUpperCase() === "GET") {
    return AUDITED_READ_PATTERNS.some((p) => p.test(relativePath));
  }
  return false;
}

export function categoryForPath(relativePath: string): AuditCategory {
  const segment = relativePath.replace(/^\//, "").split("/")[0] ?? "";
  switch (segment) {
    case "users":
    case "members":
    case "accounts":
      return "USERS";
    case "transactions":
    case "transfers":
    case "refunds":
    case "reconciliation":
    case "revenue":
    case "float-threshold":
    case "pricing-tiers":
    case "velocity":
      return "TRANSACTIONS";
    case "controls":
    case "card-settings":
    case "banners":
    case "bills":
    case "retention-policy":
      return "CONTROLS";
    case "cards":
    case "card-transactions":
    case "card-disputes":
    case "card-support":
      return "CARDS";
    case "kyc":
    case "identity":
      return "KYC";
    case "compliance":
    case "business":
    case "fraud":
      return "COMPLIANCE";
    case "referrals":
      return "REFERRALS";
    case "support":
    case "guest-support":
    case "disputes":
      return "SUPPORT";
    case "notifications":
      return "NOTIFICATIONS";
    case "security":
    case "security-events":
    case "audit-log":
    case "audit-trails":
    case "webhooks":
    case "verify-lock":
    case "force-reset":
      return "SECURITY";
    case "invites":
    case "temporary-invites":
      return "ADMIN";
    default:
      return "ADMIN";
  }
}

export function deriveAuditAction(
  method: string,
  relativePath: string,
  params?: Record<string, unknown>,
): string {
  const paramValues = new Map<string, string>();
  for (const [name, value] of Object.entries(params ?? {})) {
    if (typeof value === "string" && value) paramValues.set(value, name);
  }

  const generalised = relativePath
    .split("/")
    .map((segment) => {
      if (!segment) return segment;
      const paramName = paramValues.get(segment);
      if (paramName) return `:${paramName}`;
      if (/^\d+$/.test(segment)) return ":id";
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(segment)) return ":id";
      if (segment.length > 24) return ":id";
      return segment;
    })
    .join("/");
  return `${method.toUpperCase()} ${generalised}`;
}

export function targetFromParams(params: Record<string, unknown> | undefined): {
  targetId?: string;
  targetType?: string;
} {
  if (!params) return {};
  const preferred = ["userId", "cardId", "txId", "id", "reference", "sessionId", "key", "token"];
  for (const name of preferred) {
    const value = params[name];
    if (typeof value === "string" && value) {
      return {
        targetId: value,
        targetType:
          name === "userId" ? "user"
          : name === "cardId" ? "card"
          : name === "txId" ? "transaction"
          : name === "key" ? "control"
          : name === "reference" ? "ticket"
          : "entity",
      };
    }
  }
  return {};
}

async function forwardToSiem(row: Record<string, unknown>): Promise<void> {
  const url = process.env.ADMIN_AUDIT_SIEM_URL;
  if (!url) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(process.env.ADMIN_AUDIT_SIEM_TOKEN
          ? { Authorization: `Bearer ${process.env.ADMIN_AUDIT_SIEM_TOKEN}` }
          : {}),
      },
      body: JSON.stringify({ source: "pulsepay.admin", ...row }),
      signal: controller.signal,
    });
  } catch (err: any) {
    console.error("[AdminAudit] SIEM forward failed:", err?.message);
  } finally {
    clearTimeout(timer);
  }
}

async function reportAuditFailure(input: {
  method: string;
  path: string;
  reason: string;
}): Promise<void> {
  try {
    const { logSecurityEvent } = await import("./securityTelemetry.js");
    await logSecurityEvent("admin_audit_write_failed", {
      severity: "critical",
      endpoint: `${input.method} ${input.path}`,
      details: `Admin audit row could not be written: ${input.reason}`.slice(0, 500),
    });
  } catch (err: any) {
    console.error(`[AdminAudit] could not raise the audit-failure event: ${err?.message}`);
  }
}

export interface AdminAuditRow {
  adminId: string;
  adminStaffId: string | null;
  adminName: string | null;
  adminEmail: string;
  adminRole: string;
  action: string;
  category: AuditCategory;
  targetId?: string;
  targetType?: string;
  details: string;
  ipAddress: string | null;
  userAgent: string | null;
}

export function buildAuditRow(
  req: Request & { params?: Record<string, unknown>; body?: unknown },
  statusCode: number,
  actor: { id: string; email: string; role: string; staffId?: string | null; name?: string | null },
): AdminAuditRow {
  const relative = adminRelativePath(req.originalUrl ?? req.url ?? "");
  const { targetId, targetType } = targetFromParams(req.params as Record<string, unknown>);
  const method = (req.method ?? "GET").toUpperCase();

  return {
    adminId: actor.id,
    adminStaffId: actor.staffId ?? null,
    adminName: actor.name ?? null,
    adminEmail: actor.email,
    adminRole: actor.role,
    action: deriveAuditAction(method, relative, req.params as Record<string, unknown>),
    category: categoryForPath(relative),
    targetId,
    targetType,
    details: JSON.stringify({
      status: statusCode,
      outcome: statusCode >= 200 && statusCode < 300 ? "ok" : "refused",
      path: relative,
      query: redactAuditDetails(req.query ?? {}),
      body: MUTATING_METHODS.has(method) ? redactAuditDetails(req.body ?? {}) : undefined,
    }),
    ipAddress: req.ip ?? null,
    userAgent: (req.headers["user-agent"] as string | undefined) ?? null,
  };
}

export function adminAuditTrail(resolveActor: (req: Request) => Promise<{
  id: string;
  email: string;
  role: string;
  staffId?: string | null;
  name?: string | null;
} | null>) {
  return function adminAuditTrailMiddleware(req: Request, res: Response, next: NextFunction): void {
    const relative = adminRelativePath(req.originalUrl ?? req.url ?? "");
    if (!shouldAudit(req.method ?? "GET", relative)) return next();

    const snapshot = {
      body: req.body,
      query: req.query,
      params: (req as any).params,
    };

    res.on("finish", () => {
      void (async () => {
        try {
          const actor = await resolveActor(req);
          if (!actor) return;
          const row = buildAuditRow(
            { ...req, ...snapshot, originalUrl: req.originalUrl, method: req.method, headers: req.headers, ip: req.ip } as any,
            res.statusCode,
            actor,
          );
          await db.insert(adminAuditLogs).values(row);
          void forwardToSiem({ ...row, at: new Date().toISOString() });
        } catch (err: any) {
          console.error(
            `[AdminAudit] FAILED to record ${req.method} ${relative}: ${err?.message}`,
          );
          void reportAuditFailure({
            method: req.method ?? "?",
            path: relative,
            reason: String(err?.message ?? err),
          });
        }
      })();
    });

    next();
  };
}

export function auditRowFingerprint(row: AdminAuditRow, at: string): string {
  return crypto
    .createHash("sha256")
    .update([row.adminId, row.adminStaffId ?? "", row.action, row.targetId ?? "", at].join("|"))
    .digest("hex")
    .slice(0, 32);
}
