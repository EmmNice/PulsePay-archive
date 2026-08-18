/**
 * Session authentication routes.
 *
 * Adapters over Phase 3's `login`, the session helpers, and the Phase 7 MFA service.
 * They are the one part of the API where the credential IS a cookie, so they are also
 * the only routes that set or clear one.
 *
 * WHY THESE ARE `permission: null`
 *
 *   Logging in, completing a second factor and logging out are not actions the RBAC
 *   matrix governs — they are how an actor comes to exist, or ceases to. So they carry
 *   no `Permission`, and each handler does its own session handling rather than relying
 *   on the pipeline's actor. `publicReason` records that this is deliberate.
 *
 * WHY THE ENUMERATION ANSWERS ARE FLAT
 *
 *   Invalid credentials and a locked account both return the same generic 401. The
 *   lockout still protects — Phase 3 verifies the password even for a locked account so
 *   timing does not leak — and refusing to distinguish the two here means the endpoint
 *   cannot be used to discover which email addresses are real.
 */
import { z } from "zod";
import { login } from "../auth/login.js";
import {
  SESSION_ABSOLUTE_MS,
  SESSION_COOKIE_NAME,
  actorFor,
  completeMfa,
  mfaRequiredFor,
  revokeSession,
  verifySession,
} from "../auth/sessions.js";
import { type MfaDeps, beginMfaEnrolment, confirmMfaEnrolment, verifyMfaCode } from "../auth/mfa.js";
import { effectivePermissions, loadRoleMatrix } from "../rbac/permissions.js";
import { buildSessionCookie, clearSessionCookie } from "../http/cookies.js";
import { errors } from "../http/errors.js";
import { type RequestContext, ok } from "../http/pipeline.js";
import { auditFromRequest } from "../audit/context.js";
import { type HttpResponse, header, parseJsonBody } from "../http/request.js";
import { parseCookies } from "../http/middleware/authenticate.js";
import type { RouteDefinition } from "../http/router.js";

const loginSchema = z
  .object({
    email: z.string().trim().email().max(320),
    password: z.string().min(1).max(1024),
    businessPublicId: z.string().trim().max(64).optional(),
  })
  .strict();

const codeSchema = z.object({ code: z.string().trim().max(16) }).strict();

const SESSION_MAX_AGE_SECONDS = Math.floor(SESSION_ABSOLUTE_MS / 1000);

function setCookie(context: RequestContext, token: string): Record<string, string> {
  return { "set-cookie": buildSessionCookie(token, SESSION_MAX_AGE_SECONDS, context.deps.cookie) };
}

function sessionTokenFrom(context: RequestContext): string | null {
  return parseCookies(header(context.request, "cookie")).get(SESSION_COOKIE_NAME) ?? null;
}

function mfaDeps(context: RequestContext): MfaDeps {
  if (!context.deps.encryptionKey) {
    /*
     * MFA is inert without the key. This is a configuration error, not a client error,
     * and it says which variable — an operator hitting it in development needs to know
     * to set COLLECT_ENCRYPTION_KEY rather than to debug their authenticator app.
     */
    throw errors.notImplemented(
      "Multi-factor authentication requires COLLECT_ENCRYPTION_KEY, which is not configured.",
    );
  }
  return { db: context.deps.db, encryptionKey: context.deps.encryptionKey, now: context.deps.now };
}

export const loginRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/auth/login",
  permission: null,
  publicReason: "Logging in is how a session comes to exist; there is no actor yet.",
  async handler(context) {
    const body = loginSchema.parse(parseJsonBody(context.request));

    const result = await login(context.deps.db, {
      email: body.email,
      password: body.password,
      businessPublicId: body.businessPublicId,
      ip: context.request.ip ?? undefined,
      userAgent: header(context.request, "user-agent") ?? undefined,
      now: context.deps.now(),
    });

    switch (result.outcome) {
      case "invalid_credentials":
      case "locked_out":
        /*
         * One answer for both. A locked account and a wrong password are indistinguishable
         * to the caller, so the endpoint cannot be used to enumerate accounts or to probe
         * which ones are currently locked.
         *
         * Audited distinctly, though — the trail SHOULD separate a wrong password from a
         * lockout even where the caller's response does not. The attempted email is the
         * label; no business is named because none is established (and naming one would be
         * an enumeration oracle in the trail itself).
         */
        auditFromRequest(context, {
          action: result.outcome === "locked_out" ? "auth.locked_out" : "auth.login_failed",
          actorType: "system",
          actorLabel: body.email,
        });
        throw errors.authentication("Invalid email or password.");

      case "business_selection_required":
        // No cookie yet: the password matched more than one business and the caller must
        // say which. Returned as data, not an error — it is a normal branch of login.
        return ok({
          status: "business_selection_required",
          businesses: result.candidates,
        });

      case "mfa_required":
      case "mfa_enrollment_required":
      case "success": {
        /*
         * The password was accepted in all three — a login succeeded, whether or not a
         * second factor is still outstanding. Recorded once here with the business and the
         * user now known. MFA completion is a separate `mfa.verified` event.
         */
        auditFromRequest(context, {
          action: "auth.login_succeeded",
          actorType: "business_user",
          actorId: `business_user:${result.businessUserId}`,
          actorLabel: body.email,
          businessId: result.businessId,
          targetType: "session",
          after: { pendingSecondFactor: result.outcome !== "success" },
        });
        const status =
          result.outcome === "success"
            ? "authenticated"
            : result.outcome === "mfa_required"
              ? "mfa_required"
              : "mfa_enrollment_required";
        return withCookie(ok({ status }), setCookie(context, result.session.token));
      }
    }
  },
};

export const mfaVerifyRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/auth/mfa",
  permission: null,
  publicReason: "Completes a half-authenticated session; the session cookie is the credential.",
  async handler(context) {
    const body = codeSchema.parse(parseJsonBody(context.request));
    const session = await verifySession(context.deps.db, sessionTokenFrom(context), context.deps.now());
    if (!session.ok) throw errors.authentication("Sign in again.");

    // Already satisfied: a repeated submission is idempotent, not an error. The client
    // may have retried after a dropped response.
    if (session.principal.mfaSatisfied) return ok({ status: "authenticated" });

    const verification = await verifyMfaCode(mfaDeps(context), session.principal.businessUserId, body.code);
    if (!verification.ok) {
      auditFromRequest(context, {
        action: verification.reason === "replayed" ? "mfa.replay_detected" : "mfa.failed",
        actorType: "business_user",
        actorId: `business_user:${session.principal.businessUserId}`,
        businessId: session.principal.businessId,
        targetType: "session",
      });
      throw mfaError(verification.reason);
    }

    /*
     * The token is ROTATED on success, not merely flagged.
     *
     * A session that was observed at the half-authenticated stage — a shoulder-surfed
     * cookie, a proxy log — must not become a full session under the same token. Rotation
     * makes the pre-MFA token worthless the instant the second factor completes.
     */
    const rotated = await completeMfa(context.deps.db, {
      sessionId: session.principal.sessionId,
      now: context.deps.now(),
    });
    if (!rotated) throw errors.authentication("Sign in again.");

    auditFromRequest(context, {
      action: "mfa.verified",
      actorType: "business_user",
      actorId: `business_user:${session.principal.businessUserId}`,
      businessId: session.principal.businessId,
      targetType: "session",
    });

    return withCookie(ok({ status: "authenticated" }), setCookie(context, rotated.token));
  },
};

export const mfaSetupRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/auth/mfa/setup",
  permission: null,
  publicReason: "Enrolment follows a password check; the half-authenticated cookie is the credential.",
  async handler(context) {
    const session = await verifySession(context.deps.db, sessionTokenFrom(context), context.deps.now());
    if (!session.ok) throw errors.authentication("Sign in again.");

    const challenge = await beginMfaEnrolment(mfaDeps(context), session.principal.businessUserId);
    if ("error" in challenge) {
      // Already enrolled. Changing an existing secret is a reset, which must revoke
      // sessions and is a separate, heavier action — not something setup does quietly.
      throw errors.conflict(
        "This account already has an authenticator enrolled. Reset it from account settings.",
      );
    }

    /*
     * The secret and URI are returned exactly ONCE, here. They are never stored in a
     * form we can read back, never logged, and never returned by any other endpoint. If
     * the user loses them before confirming, they call setup again and get a fresh one.
     */
    return ok({ status: "enrolment_pending", secret: challenge.secret, otpauthUri: challenge.uri });
  },
};

export const mfaConfirmRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/auth/mfa/confirm",
  permission: null,
  publicReason: "Confirms enrolment for a half-authenticated session; the cookie is the credential.",
  async handler(context) {
    const body = codeSchema.parse(parseJsonBody(context.request));
    const session = await verifySession(context.deps.db, sessionTokenFrom(context), context.deps.now());
    if (!session.ok) throw errors.authentication("Sign in again.");

    const confirmation = await confirmMfaEnrolment(mfaDeps(context), session.principal.businessUserId, body.code);
    if (!confirmation.ok) {
      if (confirmation.reason === "no_pending_secret") {
        throw errors.validation("There is no pending enrolment to confirm. Start with setup.");
      }
      throw mfaError(confirmation.reason);
    }

    // Enrolment proven, so this session is now fully authenticated too — and the token
    // rotates, for the same reason as on ordinary MFA completion.
    const rotated = await completeMfa(context.deps.db, {
      sessionId: session.principal.sessionId,
      now: context.deps.now(),
    });
    if (!rotated) throw errors.authentication("Sign in again.");

    auditFromRequest(context, {
      action: "mfa.enrolled",
      actorType: "business_user",
      actorId: `business_user:${session.principal.businessUserId}`,
      businessId: session.principal.businessId,
      targetType: "session",
    });

    return withCookie(ok({ status: "authenticated" }), setCookie(context, rotated.token));
  },
};

export const logoutRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/auth/logout",
  permission: null,
  publicReason: "Ends a session; the cookie is the credential and is cleared in the response.",
  async handler(context) {
    const token = sessionTokenFrom(context);
    if (token) {
      const session = await verifySession(context.deps.db, token, context.deps.now());
      // Revoke server-side so the token is dead even if the cleared cookie is ignored —
      // a cookie deletion the client discards would otherwise leave a working session.
      if (session.ok) {
        await revokeSession(context.deps.db, session.principal.sessionId, "logout");
        auditFromRequest(context, {
          action: "auth.logout",
          actorType: "business_user",
          actorId: `business_user:${session.principal.businessUserId}`,
          businessId: session.principal.businessId,
          targetType: "session",
        });
      }
    }
    // Always clear, and always answer 204, whether or not there was a session. Logout is
    // not a place to report that the caller was not logged in.
    return { status: 204, headers: { "set-cookie": clearSessionCookie(context.deps.cookie) }, body: undefined };
  },
};

export const meRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/me",
  permission: null,
  publicReason: "Reports the current session; used by a frontend to decide what to render.",
  async handler(context) {
    const session = await verifySession(context.deps.db, sessionTokenFrom(context), context.deps.now());
    if (!session.ok) throw errors.authentication("Not signed in.");

    const p = session.principal;

    /*
     * Permissions are reported for what a frontend should RENDER, never as the
     * enforcement — the server checks the route's permission regardless. And they are
     * empty until the second factor is satisfied, so a half-authenticated session cannot
     * be shown a dashboard it cannot yet use.
     */
    const matrix = await loadRoleMatrix(context.deps.db);
    const actor = p.mfaSatisfied ? actorFor(p, context.deps.environment) : null;
    const permissions = actor && p.mfaSatisfied ? effectivePermissions(actor, matrix) : [];

    return ok({
      businessId: p.businessId,
      email: p.email,
      role: p.role,
      mfaSatisfied: p.mfaSatisfied,
      mfaEnrolled: p.mfaEnrolled,
      mfaRequired: mfaRequiredFor(p.role),
      liveEnabled: p.liveEnabled,
      permissions,
    });
  },
};

function withCookie(response: HttpResponse, headers: Record<string, string>): HttpResponse {
  return { ...response, headers: { ...response.headers, ...headers } };
}

/**
 * One mapping for a bad or replayed code.
 *
 * A replayed code is reported as its own thing — a correct code used twice is a signal
 * worth distinguishing from a typo — but both are 401s so neither confirms anything
 * about the secret.
 */
function mfaError(reason: "invalid_code" | "replayed" | "not_enrolled") {
  if (reason === "replayed") {
    return errors.authentication("That code was already used. Wait for the next one.");
  }
  if (reason === "not_enrolled") {
    return errors.validation("This account has no authenticator enrolled.");
  }
  return errors.authentication("That code is not valid.");
}
