import type { Express, RequestHandler } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { and, desc, eq, inArray } from "drizzle-orm";

import { identityCorrectionRequests } from "@workspace/db";

import { db } from "../db";
import { internalError } from "../http-errors";
import { sharedRateLimitStore } from "../rateLimitStore";
import { getClientIp } from "../securityTelemetry";
import {
  completeSession,
  FacialFlowError,
  getFacialStatus,
  getSessionForUser,
  handleProviderWebhook,
  initiateEnrollment,
  initiateVerification,
  redeemCaptureToken,
  withdrawConsent,
} from "./facialEnrollmentService";
import { BIOMETRIC_NOTICE_VERSION } from "./identityConfig";
import { getCustomerIdentityStatus, recordIdentityAccess } from "./identityVault";

export interface IdentityRouteGates {
  isAuthenticated: RequestHandler;
  checkSuspension: RequestHandler;
  getUserId: (req: any) => string;
  /** Public origin the capture page is served from (the customer web app). */
  publicOrigin: () => string;
}

const userKey = (req: any) => req.session?.userId ?? req.localUser?.id ?? "unauthenticated";

/** Session-opening calls: each one costs a provider token, so they get a tight bucket. */
export const facialStartLimiter = rateLimit({
  store: sharedRateLimitStore("identity-facial-start"),
  windowMs: 15 * 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { code: "RATE_LIMITED", message: "Too many attempts. Please wait a few minutes." },
});

/** Status polls and reads. Generous enough for a client polling every two seconds. */
export const identityReadLimiter = rateLimit({
  store: sharedRateLimitStore("identity-read"),
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { code: "RATE_LIMITED", message: "Too many requests. Please slow down." },
});

/**
 * The capture page authenticates with a capture token, not a session, so it is keyed by IP. Low,
 * because a legitimate capture redeems exactly one token; anything more is somebody guessing.
 */
export const captureTokenLimiter = rateLimit({
  store: sharedRateLimitStore("identity-capture-token"),
  windowMs: 15 * 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => ipKeyGenerator(getClientIp(req)),
  message: { code: "RATE_LIMITED", message: "Too many attempts. Start again in the app." },
});

export function sendFacialError(res: any, err: unknown, fallback: string): void {
  if (err instanceof FacialFlowError) {
    res.status(err.httpStatus).json({ code: err.code, message: err.message, ...err.extra });
    return;
  }
  internalError(res, err, fallback);
}

export function captureUrl(origin: string, sessionId: string, captureToken: string): string {
  // The token rides in the URL FRAGMENT: browsers never send a fragment to any server, so it does
  // not appear in access logs, proxies or the Referer header.
  return `${origin.replace(/\/+$/, "")}/identity/face-capture#s=${encodeURIComponent(sessionId)}&c=${encodeURIComponent(captureToken)}`;
}

const CORRECTION_FIELDS = new Set(["name", "date_of_birth", "gender", "bvn", "nin", "phone", "other"]);

export function registerIdentityRoutes(app: Express, gates: IdentityRouteGates): void {
  const { isAuthenticated, checkSuspension, getUserId } = gates;

  // ── Status ──────────────────────────────────────────────────────────────────

  app.get("/api/identity/status", isAuthenticated, identityReadLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [identity, facial] = await Promise.all([getCustomerIdentityStatus(userId), getFacialStatus(userId)]);
      res.json({ identity, facial, noticeVersion: BIOMETRIC_NOTICE_VERSION });
    } catch (err) {
      sendFacialError(res, err, "Could not load your verification status");
    }
  });

  // ── Facial enrollment ──────────────────────────────────────────────────────

  app.post(
    "/api/identity/facial/enrollment/initiate",
    isAuthenticated,
    checkSuspension,
    facialStartLimiter,
    async (req: any, res) => {
      try {
        const userId = getUserId(req);
        const opened = await initiateEnrollment(userId, {
          consentGranted: req.body?.consent === true,
          ip: getClientIp(req),
        });
        res.status(201).json({
          sessionId: opened.sessionId,
          kind: opened.kind,
          expiresAt: opened.expiresAt,
          environment: opened.environment,
          captureUrl: captureUrl(gates.publicOrigin(), opened.sessionId, opened.captureToken),
        });
      } catch (err) {
        sendFacialError(res, err, "Could not start face enrollment");
      }
    },
  );

  app.post(
    "/api/identity/facial/verification/initiate",
    isAuthenticated,
    checkSuspension,
    facialStartLimiter,
    async (req: any, res) => {
      try {
        const purpose = req.body?.purpose === "ACCOUNT_RECOVERY" ? "ACCOUNT_RECOVERY" : "STEP_UP";
        const opened = await initiateVerification(getUserId(req), { purpose });
        res.status(201).json({
          sessionId: opened.sessionId,
          kind: opened.kind,
          expiresAt: opened.expiresAt,
          environment: opened.environment,
          captureUrl: captureUrl(gates.publicOrigin(), opened.sessionId, opened.captureToken),
        });
      } catch (err) {
        sendFacialError(res, err, "Could not start the face check");
      }
    },
  );

  /**
   * Completion. The body may name the provider job the capture produced. It is NOT a result:
   * `success`, `verified`, `status` or anything else a client sends here is ignored, and the
   * decision comes from the provider's server-side status.
   */
  app.post(
    "/api/identity/facial/sessions/:sessionId/complete",
    isAuthenticated,
    checkSuspension,
    identityReadLimiter,
    async (req: any, res) => {
      try {
        const jobRef = typeof req.body?.jobId === "string" ? req.body.jobId.trim() : null;
        const result = await completeSession(getUserId(req), String(req.params.sessionId), { jobRef });
        res.json(result);
      } catch (err) {
        sendFacialError(res, err, "Could not check the result");
      }
    },
  );

  app.get("/api/identity/facial/sessions/:sessionId", isAuthenticated, identityReadLimiter, async (req: any, res) => {
    try {
      res.json(await getSessionForUser(getUserId(req), String(req.params.sessionId)));
    } catch (err) {
      sendFacialError(res, err, "Could not check the result");
    }
  });

  // ── Consent ────────────────────────────────────────────────────────────────

  app.get("/api/identity/facial/consent", isAuthenticated, identityReadLimiter, async (req: any, res) => {
    try {
      const status = await getFacialStatus(getUserId(req));
      res.json({ consent: status.consent, enrollment: status.enrollment });
    } catch (err) {
      sendFacialError(res, err, "Could not load consent");
    }
  });

  app.post("/api/identity/facial/consent/withdraw", isAuthenticated, facialStartLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const result = await withdrawConsent(userId, "CUSTOMER_REQUEST");
      await recordIdentityAccess(
        { type: "customer", id: userId, ip: getClientIp(req) },
        { action: "CONSENT_WITHDRAWN", targetUserId: userId },
      ).catch(() => {});
      res.json({ ...result, enrollmentRevoked: true });
    } catch (err) {
      sendFacialError(res, err, "Could not withdraw consent");
    }
  });

  // ── Data correction (NDPA rectification) ────────────────────────────────────

  app.post("/api/identity/corrections", isAuthenticated, checkSuspension, facialStartLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const field = String(req.body?.field ?? "").toLowerCase();
      const description = String(req.body?.description ?? "").trim();
      if (!CORRECTION_FIELDS.has(field) || description.length < 10 || description.length > 1000) {
        res.status(400).json({ code: "INVALID_REQUEST", message: "Tell us which detail is wrong and what it should be." });
        return;
      }
      const open = await db
        .select({ id: identityCorrectionRequests.id })
        .from(identityCorrectionRequests)
        .where(and(eq(identityCorrectionRequests.userId, userId), eq(identityCorrectionRequests.status, "OPEN")));
      if (open.length >= 3) {
        res.status(429).json({ code: "TOO_MANY_OPEN", message: "You already have open correction requests." });
        return;
      }
      const [row] = await db
        .insert(identityCorrectionRequests)
        .values({ userId, field, description })
        .returning({ id: identityCorrectionRequests.id, status: identityCorrectionRequests.status, createdAt: identityCorrectionRequests.createdAt });
      res.status(201).json(row);
    } catch (err) {
      internalError(res, err, "Could not submit the request");
    }
  });

  app.get("/api/identity/corrections", isAuthenticated, identityReadLimiter, async (req: any, res) => {
    try {
      const rows = await db
        .select({
          id: identityCorrectionRequests.id,
          field: identityCorrectionRequests.field,
          status: identityCorrectionRequests.status,
          resolutionNote: identityCorrectionRequests.resolutionNote,
          createdAt: identityCorrectionRequests.createdAt,
          resolvedAt: identityCorrectionRequests.resolvedAt,
        })
        .from(identityCorrectionRequests)
        .where(
          and(
            eq(identityCorrectionRequests.userId, getUserId(req)),
            inArray(identityCorrectionRequests.status, ["OPEN", "REVERIFY", "REJECTED"]),
          ),
        )
        .orderBy(desc(identityCorrectionRequests.createdAt))
        .limit(20);
      res.json({ requests: rows });
    } catch (err) {
      internalError(res, err, "Could not load requests");
    }
  });

  // ── Capture page (no customer session — capture token only) ────────────────

  app.post("/api/identity/facial/capture/config", captureTokenLimiter, async (req: any, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const out = await redeemCaptureToken(String(req.body?.captureToken ?? ""));
      res.json(out);
    } catch (err) {
      sendFacialError(res, err, "Could not start the camera check");
    }
  });

  // ── Provider callback ──────────────────────────────────────────────────────

  app.post("/api/webhooks/smile-id", async (req: any, res) => {
    try {
      const out = await handleProviderWebhook(req.headers);
      res.status(out.status).json(out.body);
    } catch (err) {
      // 500 so the provider retries; the reconciler would catch it anyway.
      internalError(res, err, "Callback processing failed");
    }
  });
}
