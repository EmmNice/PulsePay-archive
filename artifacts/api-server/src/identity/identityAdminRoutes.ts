import type { Express, RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { and, desc, eq } from "drizzle-orm";

import { identityCorrectionRequests } from "@workspace/db";

import { db } from "../db";
import { internalError } from "../http-errors";
import { sharedRateLimitStore } from "../rateLimitStore";
import { getClientIp, logSecurityEvent } from "../securityTelemetry";
import { revokeEnrollment } from "./facialEnrollmentService";
import { eraseIdentityForClosedAccount, listPendingProviderDeletions, markProviderDeletionDone } from "./identityRetention";
import {
  clearDuplicateFlag,
  getIdentityRecordDetail,
  listIdentityAccessLogs,
  listVerificationFailures,
  recordIdentityAccess,
  searchIdentityRecords,
  type StaffActor,
} from "./identityVault";

export interface IdentityAdminGates {
  isAdminMiddleware: RequestHandler;
  requirePermission: (permission: "identity.read" | "identity.audit.read" | "identity.manage" | "identity.erase") => RequestHandler;
  /** Four-eyes gate for erasure (fourEyes.ts IDENTITY_ERASE): a second super admin must approve. */
  eraseDualControl: RequestHandler;
}

/**
 * Staff identity console.
 *
 * Every response is masked: there is no route here that returns a full BVN, NIN or image, and no
 * "reveal" — the vault does not hold full numbers to reveal. Every route writes an
 * `identity_access_logs` row naming the staff member; opening a full record additionally requires
 * a stated reason. The generic admin audit middleware records the same requests independently.
 */

function actorOf(req: any): StaffActor {
  const staff = req.staff;
  return {
    id: String(staff?.staffId ?? staff?.id ?? req.staffFlags?.id ?? "unknown"),
    email: staff?.email ?? null,
    ip: getClientIp(req),
  };
}

function reasonOf(value: unknown): string | null {
  const reason = String(value ?? "").trim();
  return reason.length >= 10 && reason.length <= 300 ? reason : null;
}

const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Staff search and record opens: 30 a minute per staff member. Generous for someone working a
 * queue, and a ceiling on a compromised staff session walking the customer base.
 */
export const identityStaffLimiter = rateLimit({
  store: sharedRateLimitStore("identity-staff"),
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => String(req.staff?.staffId ?? req.staffFlags?.id ?? "unknown-staff"),
  message: { code: "RATE_LIMITED", message: "Too many identity lookups. Wait a minute." },
});

export function registerIdentityAdminRoutes(app: Express, gates: IdentityAdminGates): void {
  const { isAdminMiddleware, requirePermission, eraseDualControl } = gates;

  /**
   * Search. POST so a typed BVN/NIN travels in the body — which the admin audit redacts — rather
   * than in a query string that lands in access logs. Exact matches only: no prefix or partial
   * search, so the endpoint cannot be used to walk the customer base.
   */
  app.post(
    "/api/admin/identity/records/search",
    isAdminMiddleware,
    requirePermission("identity.read"),
    identityStaffLimiter,
    async (req: any, res) => {
      try {
        const body = req.body ?? {};
        const userId = typeof body.userId === "string" && USER_ID_RE.test(body.userId.trim()) ? body.userId.trim() : undefined;
        const email = typeof body.email === "string" && body.email.includes("@") ? body.email : undefined;
        const identityNumber = typeof body.identityNumber === "string" ? body.identityNumber : undefined;
        const status = typeof body.status === "string" ? body.status : undefined;
        const duplicatesOnly = body.duplicatesOnly === true;
        if (!userId && !email && !identityNumber && !status && !duplicatesOnly) {
          res.status(400).json({ code: "SEARCH_TERM_REQUIRED", message: "Enter a customer ID, email, BVN/NIN or a filter." });
          return;
        }
        const results = await searchIdentityRecords({ userId, email, identityNumber, status, duplicatesOnly, limit: 25 });
        await recordIdentityAccess(actorOf(req), {
          action: "SEARCH",
          // Which kinds of term were used — never the term itself.
          fields: [
            userId && "userId",
            email && "email",
            identityNumber && "identityNumber",
            status && "status",
            duplicatesOnly && "duplicatesOnly",
          ].filter(Boolean) as string[],
          reason: `results=${results.length}`,
        });
        res.json({ results, masked: true });
      } catch (err) {
        internalError(res, err, "Search failed");
      }
    },
  );

  app.get(
    "/api/admin/identity/records/:userId",
    isAdminMiddleware,
    requirePermission("identity.read"),
    identityStaffLimiter,
    async (req: any, res) => {
      try {
        const userId = String(req.params.userId ?? "");
        if (!USER_ID_RE.test(userId)) {
          res.status(404).json({ message: "Not found" });
          return;
        }
        const reason = reasonOf(req.query?.reason);
        if (!reason) {
          res.status(400).json({ code: "ACCESS_REASON_REQUIRED", message: "State why you are opening this record (10–300 characters)." });
          return;
        }
        const detail = await getIdentityRecordDetail(userId);
        if (!detail) {
          res.status(404).json({ message: "Not found" });
          return;
        }
        const actor = actorOf(req);
        await recordIdentityAccess(actor, {
          action: "VIEW_RECORD",
          targetUserId: userId,
          reason,
          fields: ["kyc", "bvn.masked", "nin.masked", "facial", "events", "providerRefs"],
        });
        logSecurityEvent("identity_record_viewed", {
          userId,
          ipAddress: actor.ip,
          endpoint: "/api/admin/identity/records/:userId",
          details: `Identity record opened by staff ${actor.id}`,
        }).catch(() => {});
        res.json({ ...detail, masked: true });
      } catch (err) {
        internalError(res, err, "Could not load the identity record");
      }
    },
  );

  app.get(
    "/api/admin/identity/failures",
    isAdminMiddleware,
    requirePermission("identity.read"),
    async (req: any, res) => {
      try {
        const kind = typeof req.query?.kind === "string" ? req.query.kind : undefined;
        const failures = await listVerificationFailures({ kind, limit: 100 });
        await recordIdentityAccess(actorOf(req), { action: "LIST_FAILURES", fields: kind ? [kind] : [] });
        res.json({ failures });
      } catch (err) {
        internalError(res, err, "Could not load verification failures");
      }
    },
  );

  app.get(
    "/api/admin/identity/audit",
    isAdminMiddleware,
    requirePermission("identity.audit.read"),
    async (req: any, res) => {
      try {
        const target = typeof req.query?.userId === "string" && USER_ID_RE.test(req.query.userId) ? req.query.userId : undefined;
        const entries = await listIdentityAccessLogs({ targetUserId: target, limit: 200 });
        await recordIdentityAccess(actorOf(req), { action: "VIEW_AUDIT", targetUserId: target ?? null });
        res.json({ entries });
      } catch (err) {
        internalError(res, err, "Could not load the audit log");
      }
    },
  );

  app.post(
    "/api/admin/identity/records/:userId/facial/revoke",
    isAdminMiddleware,
    requirePermission("identity.manage"),
    async (req: any, res) => {
      try {
        const userId = String(req.params.userId ?? "");
        const reason = reasonOf(req.body?.reason);
        if (!USER_ID_RE.test(userId) || !reason) {
          res.status(400).json({ code: "ACCESS_REASON_REQUIRED", message: "A reason (10–300 characters) is required." });
          return;
        }
        const revoked = await revokeEnrollment(userId, reason);
        await recordIdentityAccess(actorOf(req), { action: "REVOKE_FACIAL_ENROLLMENT", targetUserId: userId, reason });
        res.json({ revoked });
      } catch (err) {
        internalError(res, err, "Could not revoke the enrollment");
      }
    },
  );

  /**
   * Clear a duplicate-identity flag after review. The reviewed pair is remembered and not raised
   * again; a match with any other account still flags.
   */
  app.post(
    "/api/admin/identity/records/:userId/duplicate/clear",
    isAdminMiddleware,
    requirePermission("identity.manage"),
    async (req: any, res) => {
      try {
        const userId = String(req.params.userId ?? "");
        const reason = reasonOf(req.body?.reason);
        if (!USER_ID_RE.test(userId) || !reason) {
          res.status(400).json({ code: "ACCESS_REASON_REQUIRED", message: "A reason (10–300 characters) is required." });
          return;
        }
        const cleared = await clearDuplicateFlag(userId);
        if (!cleared) {
          res.status(404).json({ message: "No duplicate flag on this record" });
          return;
        }
        await recordIdentityAccess(actorOf(req), { action: "CLEAR_DUPLICATE_FLAG", targetUserId: userId, reason });
        res.json({ cleared: true });
      } catch (err) {
        internalError(res, err, "Could not clear the flag");
      }
    },
  );

  /**
   * Authorized erasure of a closed customer's identity data, once the account lifecycle has marked
   * it ELIGIBLE_FOR_ERASURE (its retention period has expired). Super admin only, reason required,
   * refused for any other account state. The access log keeps a tombstone of who erased it and why.
   */
  app.post(
    "/api/admin/identity/records/:userId/erase",
    isAdminMiddleware,
    requirePermission("identity.erase"),
    eraseDualControl,
    async (req: any, res) => {
      try {
        const userId = String(req.params.userId ?? "");
        const reason = reasonOf(req.body?.reason);
        if (!USER_ID_RE.test(userId) || !reason) {
          res.status(400).json({ code: "ACCESS_REASON_REQUIRED", message: "A reason (10–300 characters) is required." });
          return;
        }
        const out = await eraseIdentityForClosedAccount(userId);
        if (!out.erased) {
          res.status(409).json({ code: out.reason, message: "Only an account whose retention has expired (ELIGIBLE_FOR_ERASURE) can be erased." });
          return;
        }
        await recordIdentityAccess(actorOf(req), { action: "ERASE_IDENTITY", targetUserId: userId, reason, fields: Object.keys(out.counts) });
        res.json(out);
      } catch (err) {
        internalError(res, err, "Could not erase the identity record");
      }
    },
  );

  /** Face references awaiting deletion at the provider. Shows the subject id staff need there. */
  app.get(
    "/api/admin/identity/provider-deletions",
    isAdminMiddleware,
    requirePermission("identity.manage"),
    async (req: any, res) => {
      try {
        const pending = await listPendingProviderDeletions();
        await recordIdentityAccess(actorOf(req), { action: "LIST_PROVIDER_DELETIONS", reason: `count=${pending.length}` });
        res.json({ pending });
      } catch (err) {
        internalError(res, err, "Could not load pending deletions");
      }
    },
  );

  app.post(
    "/api/admin/identity/enrollments/:enrollmentId/provider-deleted",
    isAdminMiddleware,
    requirePermission("identity.manage"),
    async (req: any, res) => {
      try {
        const id = String(req.params.enrollmentId ?? "");
        const reason = reasonOf(req.body?.reason);
        if (!/^[0-9a-f-]{36}$/i.test(id) || !reason) {
          res.status(400).json({ code: "ACCESS_REASON_REQUIRED", message: "Give the provider deletion reference (10–300 characters)." });
          return;
        }
        const out = await markProviderDeletionDone(id);
        if (!out.done) {
          res.status(404).json({ message: "No pending provider deletion for this enrollment" });
          return;
        }
        await recordIdentityAccess(actorOf(req), { action: "PROVIDER_DELETION_DONE", targetUserId: out.userId, reason, fields: [id] });
        res.json({ done: true });
      } catch (err) {
        internalError(res, err, "Could not record the deletion");
      }
    },
  );

  app.get(
    "/api/admin/identity/corrections",
    isAdminMiddleware,
    requirePermission("identity.read"),
    async (req: any, res) => {
      try {
        const rows = await db
          .select()
          .from(identityCorrectionRequests)
          .where(eq(identityCorrectionRequests.status, "OPEN"))
          .orderBy(desc(identityCorrectionRequests.createdAt))
          .limit(100);
        await recordIdentityAccess(actorOf(req), { action: "LIST_CORRECTIONS" });
        res.json({ requests: rows });
      } catch (err) {
        internalError(res, err, "Could not load correction requests");
      }
    },
  );

  /**
   * Resolve a correction. Staff cannot overwrite a verified attribute — it came from 9PSB — so
   * the outcomes are REVERIFY (customer re-runs verification) or REJECTED, each with a note.
   */
  app.post(
    "/api/admin/identity/corrections/:id/resolve",
    isAdminMiddleware,
    requirePermission("identity.manage"),
    async (req: any, res) => {
      try {
        const id = String(req.params.id ?? "");
        const outcome = req.body?.outcome === "REVERIFY" ? "REVERIFY" : req.body?.outcome === "REJECTED" ? "REJECTED" : null;
        const note = reasonOf(req.body?.note);
        if (!outcome || !note) {
          res.status(400).json({ code: "INVALID_REQUEST", message: "Choose REVERIFY or REJECTED and add a note (10–300 characters)." });
          return;
        }
        const actor = actorOf(req);
        const [row] = await db
          .update(identityCorrectionRequests)
          .set({ status: outcome, resolutionNote: note, resolvedBy: actor.id, resolvedAt: new Date() })
          .where(and(eq(identityCorrectionRequests.id, id), eq(identityCorrectionRequests.status, "OPEN")))
          .returning();
        if (!row) {
          res.status(404).json({ message: "Not found or already resolved" });
          return;
        }
        await recordIdentityAccess(actor, { action: `CORRECTION_${outcome}`, targetUserId: row.userId, reason: note });
        res.json({ request: row });
      } catch (err) {
        internalError(res, err, "Could not resolve the request");
      }
    },
  );
}
