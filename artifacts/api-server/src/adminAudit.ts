/**
 * The admin audit trail — every action, recorded by the framework rather than by hand.
 *
 * ## What was wrong
 *
 * `admin_audit_logs` carried this comment in the schema:
 *
 *     Every admin action is recorded here. Immutable — no UPDATE/DELETE allowed.
 *
 * Both halves were false. `logAdminAction` had **two** call sites out of 152 admin
 * routes — enabling the webhook allowlist, and a client-side self-report endpoint — so
 * balance adjustments, refunds, referral payouts, suspensions, KYC decisions and card
 * terminations wrote nothing. And the table had no trigger, so an UPDATE or DELETE
 * against it simply succeeded.
 *
 * ## Why this is middleware and not 150 call sites
 *
 * The obvious fix is to add `logAdminAction(...)` to every mutating handler. That fails
 * in two ways that matter: somebody has to remember it in each of 150 places today, and
 * again in every admin route added afterwards — and the ones that get forgotten are
 * invisible, because a missing audit entry looks exactly like an action that never
 * happened. Coverage that depends on discipline is not coverage.
 *
 * Mounted on the admin router, this records what the request WAS and how it ended,
 * automatically, including routes that do not exist yet.
 *
 * ## What is recorded, and what is deliberately not
 *
 * Every mutating request (POST, PATCH, PUT, DELETE), whatever its outcome — a refused
 * one is often more interesting than a successful one. Plus a small set of reads that
 * disclose customer data: full account detail, compliance exports, card support search.
 *
 * NOT every read. The console polls `/api/admin/session` continuously and refetches
 * stats and queues on timers; recording those would add tens of thousands of rows a day
 * that describe a browser rather than a person, and an audit trail nobody can read
 * through is not an audit trail. The disclosure-shaped reads are listed explicitly
 * below, which is the honest version of "who viewed what".
 *
 * ## Failure behaviour
 *
 * Best-effort, logged loudly on failure. Worth stating plainly rather than dressing up:
 * the record is written after the response is on its way, so a failed write cannot undo
 * an action that already happened. The alternative — writing the audit row inside the
 * same transaction as every admin mutation — would be stronger, and is not reachable
 * from middleware for handlers that manage their own transactions. This is a real
 * residual risk: a database that accepts the mutation and rejects the audit insert
 * leaves an unrecorded action, and the console error is the only trace.
 */
import crypto from "crypto";

import { adminAuditLogs } from "@workspace/db";
import type { Request, Response, NextFunction } from "express";

import { db } from "./db.js";

/** Categories `admin_audit_logs.category` accepts. */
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

/**
 * Reads that disclose customer data, and are therefore recorded.
 *
 * Matched as path prefixes after `/api/admin`. Everything else that is a GET is treated
 * as navigation — see the note above on why polling is excluded.
 */
const AUDITED_READ_PATTERNS: readonly RegExp[] = [
  /^\/users\/[^/]+\/details/,
  /^\/users\/[^/]+\/cards/,
  /^\/users\/[^/]+\/card-transactions/,
  // The unified customer lookup and the customer 360 profile are disclosure reads.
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
];

/**
 * Endpoints excluded even when they mutate, because they are console mechanics rather
 * than administrative actions.
 *
 * The OTP pair is how an admin signs IN; those attempts are already recorded as security
 * events, with the failure detail this table does not carry. Recording them here as well
 * would double every login in the trail without adding anything.
 */
const EXCLUDED_PATTERNS: readonly RegExp[] = [/^\/otp\/(send|verify)$/, /^\/audit-log\/client$/];

/** Keys whose values must never reach an audit row. */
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
  "pan",
  "bvn",
  "nin",
  "challengetoken",
  "signature",
];

const REDACTED = "[redacted]";

/**
 * Copy a request body with secrets removed.
 *
 * An audit trail is read by more people than the systems it describes, and it is kept
 * for years — so a PIN or a BVN landing in `details` turns the safest table in the
 * database into the most dangerous one. Matching is on the lower-cased key so
 * `newPin`, `new_pin` and `NEWPIN` are all caught, and it recurses because these bodies
 * nest.
 *
 * Long strings are truncated rather than stored whole: a base64 document upload in an
 * audit row is megabytes of noise that hides the field somebody actually needs to see.
 */
export function redactAuditDetails(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (value === null || value === undefined) return value;

  if (typeof value === "string") {
    return value.length > 512 ? `${value.slice(0, 512)}…[${value.length} chars]` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;

  if (Array.isArray(value)) {
    // Cap the array too: a bulk action can carry hundreds of ids, and the first 50 is
    // enough to identify what was done. The full count is preserved below.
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

/** The `/api/admin`-relative path, without the query string. */
export function adminRelativePath(originalUrl: string): string {
  const path = originalUrl.split("?")[0] ?? "";
  const at = path.indexOf("/api/admin");
  return at === -1 ? path : path.slice(at + "/api/admin".length) || "/";
}

/** Should this request produce an audit row? */
export function shouldAudit(method: string, relativePath: string): boolean {
  if (EXCLUDED_PATTERNS.some((p) => p.test(relativePath))) return false;
  if (MUTATING_METHODS.has(method.toUpperCase())) return true;
  if (method.toUpperCase() === "GET") {
    return AUDITED_READ_PATTERNS.some((p) => p.test(relativePath));
  }
  return false;
}

/**
 * Which part of the console this was.
 *
 * Derived from the first path segment so a new route is categorised without anyone
 * choosing a category by hand — the unrecognised case is `ADMIN` rather than a throw,
 * because a slightly miscategorised audit row is much better than a dropped one.
 */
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

/**
 * A stable action name, e.g. `PATCH /users/:id/balance`.
 *
 * Route parameters are replaced with `:id` so the same action taken against different
 * customers groups together — otherwise "what has this admin been doing" requires
 * reading every row instead of counting them. The specific target is not lost: it goes
 * in `target_id`.
 */
export function deriveAuditAction(
  method: string,
  relativePath: string,
  params?: Record<string, unknown>,
): string {
  /*
   * The parsed route params are the authoritative way to do this.
   *
   * Guessing from the shape of a segment was the first attempt and it was wrong for the
   * commonest case: a user id like `u1` is neither numeric nor a UUID nor long, so
   * `PATCH /users/u1/balance` and `PATCH /users/u2/balance` were recorded as two
   * different actions. Express has already told us which segments were parameters, so
   * matching on their VALUES generalises exactly and needs no heuristic at all.
   */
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
      /*
       * Fallback for callers with no params to hand — the middleware always has them,
       * but `buildAuditRow` is also useful in isolation and an obvious id shape should
       * not be recorded as if it were a route name.
       */
      if (/^\d+$/.test(segment)) return ":id";
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(segment)) return ":id";
      if (segment.length > 24) return ":id";
      return segment;
    })
    .join("/");
  return `${method.toUpperCase()} ${generalised}`;
}

/** The entity acted on, taken from the route params Express already parsed. */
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

/**
 * Optional forwarding to an external log sink (SIEM).
 *
 * The requirement is that a compromised super-admin cannot erase their tracks. The
 * database trigger stops them rewriting history in place; shipping a copy off-box is
 * what stops them dropping the table. Both halves are needed and this is the second.
 *
 * Fire-and-forget, with a hard timeout, because an unreachable log collector must never
 * become an outage of the admin console.
 *
 * NOT VERIFIED END TO END. There is no collector in this environment, so what is tested
 * is the payload shape, the redaction, and that a failing sink cannot break a request.
 * Pointing `ADMIN_AUDIT_SIEM_URL` at a real Datadog or CloudWatch intake needs a
 * credential this codebase does not have.
 */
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

/**
 * Report that an admin action went unrecorded.
 *
 * Imported dynamically for two reasons. It keeps `securityTelemetry` out of this module's import
 * graph, which matters because this module is unit-tested with only `db` mocked — a static import
 * would drag the whole telemetry surface into every one of those tests. And it means the cost is
 * paid only on the path that has already failed.
 *
 * Swallows its own errors on purpose. This is the last line of defence; if it throws there is
 * nowhere further to escalate, and it is called from a `res.on("finish")` handler where an unhandled
 * rejection would crash the process over a logging problem.
 */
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
      /*
       * No admin id and no request body. The row that failed to write is gone, and this event is
       * about the GAP, not a second copy of the evidence — putting a redacted body here would create
       * a parallel audit record in a table with different retention and different access rules.
       */
      details: `Admin audit row could not be written: ${input.reason}`.slice(0, 500),
    });
  } catch (err: any) {
    console.error(`[AdminAudit] could not raise the audit-failure event: ${err?.message}`);
  }
}

export interface AdminAuditRow {
  adminId: string;
  /**
   * `PP0234` — the acting officer's staff ID.
   *
   * Null only when the acting admin has no staffing record, which after the backfill means a row
   * created outside every normal path. It is left null rather than filled with a placeholder: an
   * audit line that names nobody is a finding, and `"UNKNOWN"` would make it look like a value.
   */
  adminStaffId: string | null;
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

/** Build the row. Separated from the write so it can be tested without a database. */
export function buildAuditRow(
  req: Request & { params?: Record<string, unknown>; body?: unknown },
  statusCode: number,
  actor: { id: string; email: string; role: string; staffId?: string | null },
): AdminAuditRow {
  const relative = adminRelativePath(req.originalUrl ?? req.url ?? "");
  const { targetId, targetType } = targetFromParams(req.params as Record<string, unknown>);
  const method = (req.method ?? "GET").toUpperCase();

  return {
    adminId: actor.id,
    adminStaffId: actor.staffId ?? null,
    adminEmail: actor.email,
    adminRole: actor.role,
    action: deriveAuditAction(method, relative, req.params as Record<string, unknown>),
    category: categoryForPath(relative),
    targetId,
    targetType,
    details: JSON.stringify({
      // The outcome, so a refused attempt is distinguishable from a completed one.
      status: statusCode,
      outcome: statusCode >= 200 && statusCode < 300 ? "ok" : "refused",
      path: relative,
      query: redactAuditDetails(req.query ?? {}),
      body: MUTATING_METHODS.has(method) ? redactAuditDetails(req.body ?? {}) : undefined,
    }),
    // `req.ip`, not the raw forwarded header: the proxy appends to X-Forwarded-For, so
    // its left-most entry is caller-supplied and an audit trail is exactly the wrong
    // place to record an address an attacker chose.
    ipAddress: req.ip ?? null,
    userAgent: (req.headers["user-agent"] as string | undefined) ?? null,
  };
}

/**
 * The middleware.
 *
 * `res.on("finish")` rather than wrapping `res.json`: it fires exactly once for every
 * response including ones produced by error handlers, and it gives the real status code.
 * The work happens after the response has been flushed, so auditing adds nothing to the
 * latency an administrator feels.
 */
export function adminAuditTrail(resolveActor: (req: Request) => Promise<{
  id: string;
  email: string;
  role: string;
  /**
   * The acting officer's `PP0234`. Optional so a caller that cannot resolve one still audits.
   *
   * Rows written before the format change carry a `PP-YYYY-NNNN` id and keep it — this table is
   * append-only and UPDATE-blocked, and those values are evidence. `isStaffId` recognises both
   * generations so such a row still counts as attributed.
   */
  staffId?: string | null;
} | null>) {
  return function adminAuditTrailMiddleware(req: Request, res: Response, next: NextFunction): void {
    const relative = adminRelativePath(req.originalUrl ?? req.url ?? "");
    if (!shouldAudit(req.method ?? "GET", relative)) return next();

    // Captured now: a handler is free to mutate req.body, and what was SENT is what the
    // trail has to record.
    const snapshot = {
      body: req.body,
      query: req.query,
      params: (req as any).params,
    };

    res.on("finish", () => {
      void (async () => {
        try {
          const actor = await resolveActor(req);
          if (!actor) return; // Not an identified admin — the security event covers it.
          const row = buildAuditRow(
            { ...req, ...snapshot, originalUrl: req.originalUrl, method: req.method, headers: req.headers, ip: req.ip } as any,
            res.statusCode,
            actor,
          );
          await db.insert(adminAuditLogs).values(row);
          void forwardToSiem({ ...row, at: new Date().toISOString() });
        } catch (err: any) {
          /*
           * Loud, because a silent audit failure is the thing this module exists to prevent. There
           * is nothing to roll back — the action has already completed and the response is flushed.
           *
           * ── WHY THIS ALSO RAISES A SECURITY EVENT ──────────────────────────
           *
           * A console line is invisible. Nobody reads container logs, and the one moment somebody
           * needs to know an admin action went unrecorded is the moment they are reconstructing what
           * happened — by which time the log has rotated. Under a "every action MUST be logged"
           * standard, the failure to log is itself a reportable event, so it goes where reportable
           * events go: the security queue an operator actually watches.
           *
           * Deliberately fire-and-forget and deliberately last. If raising the event fails too there
           * is nowhere left to go, and throwing from here would take down a response that has
           * already been sent.
           */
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

/** Stable id for a row, used by the export endpoint's integrity hash. */
export function auditRowFingerprint(row: AdminAuditRow, at: string): string {
  return crypto
    .createHash("sha256")
    .update([row.adminId, row.adminStaffId ?? "", row.action, row.targetId ?? "", at].join("|"))
    .digest("hex")
    .slice(0, 32);
}
