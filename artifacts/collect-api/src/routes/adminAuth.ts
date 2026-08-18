/**
 * Staff authentication for the admin console.
 *
 * These routes carry `permission: null` and verify the session themselves, exactly
 * as the merchant auth routes do — a route that checks a credential cannot require
 * one to have already been checked. Each states a `publicReason`, and each appears
 * in `EXPECTED_PUBLIC_ROUTES`, so adding one is a visible decision rather than a
 * quiet exemption.
 *
 * THE SHAPE OF THE FLOW
 *
 *   POST /v1/admin/auth/login        password → a session that holds NOTHING
 *   POST /v1/admin/auth/mfa/setup    enrol a second factor (first sign-in only)
 *   POST /v1/admin/auth/mfa/confirm  prove the factor works, session becomes usable
 *   POST /v1/admin/auth/mfa          subsequent sign-ins: prove a code
 *   POST /v1/admin/auth/logout       revoke server-side and clear the cookie
 *   GET  /v1/admin/me                what the console needs to render itself
 *
 * There is no branch in which a password alone produces an authorized session. MFA
 * is mandatory for every staff role.
 *
 * EVERY OUTCOME IS AUDITED, including the failures. A failed staff login is a more
 * interesting security event than a successful one, and `staff.locked_out` is the
 * signal that someone is being attacked rather than being forgetful.
 */
import { z } from "zod";
import { auditFromRequest } from "../audit/context.js";
import { errors } from "../http/errors.js";
import { parseCookies } from "../http/middleware/authenticate.js";
import { buildStaffSessionCookie, clearStaffSessionCookie } from "../http/cookies.js";
import { type RequestContext, ok } from "../http/pipeline.js";
import { header } from "../http/request.js";
import type { RouteDefinition } from "../http/router.js";
import {
  STAFF_SESSION_ABSOLUTE_MS,
  STAFF_SESSION_COOKIE_NAME,
  completeStaffMfa,
  revokeStaffSession,
  verifyStaffSession,
} from "../admin/staffSessions.js";
import { loginStaff } from "../admin/staffLogin.js";
import {
  type StaffMfaDeps,
  beginStaffMfaEnrolment,
  confirmStaffMfaEnrolment,
  verifyStaffMfaCode,
} from "../admin/staffMfa.js";
import { staffPermissionsFor } from "../rbac/staffPermissions.js";

const loginSchema = z
  .object({
    email: z.string().trim().email().max(320),
    password: z.string().min(1).max(1024),
  })
  .strict();

const codeSchema = z.object({ code: z.string().trim().max(16) }).strict();

const STAFF_MAX_AGE_SECONDS = Math.floor(STAFF_SESSION_ABSOLUTE_MS / 1000);

function setStaffCookie(context: RequestContext, token: string): Record<string, string> {
  return {
    "set-cookie": buildStaffSessionCookie(token, STAFF_MAX_AGE_SECONDS, context.deps.cookie),
  };
}

function staffTokenFrom(context: RequestContext): string | null {
  return parseCookies(header(context.request, "cookie")).get(STAFF_SESSION_COOKIE_NAME) ?? null;
}

function staffMfaDeps(context: RequestContext): StaffMfaDeps {
  if (!context.deps.encryptionKey) {
    /*
     * Named 501 rather than a 500. The console cannot function without a second
     * factor and the second factor cannot function without the key, so this is a
     * deployment that is not finished — and the message says which variable, so an
     * operator does not spend the afternoon debugging their authenticator app.
     */
    throw errors.notImplemented(
      "Staff authentication requires COLLECT_ENCRYPTION_KEY, which is not configured. " +
        "The admin console cannot be used until it is set.",
    );
  }
  return { db: context.deps.db, encryptionKey: context.deps.encryptionKey, now: context.deps.now };
}

/**
 * Resolve the caller's half-authenticated session.
 *
 * Used by the three MFA routes. They run before authorization, so they cannot rely
 * on `context.actor` — and they must accept a session whose second factor is NOT
 * yet satisfied, which is precisely the session the pipeline grants nothing to.
 */
async function requireStaffSession(context: RequestContext) {
  const token = staffTokenFrom(context);
  const session = await verifyStaffSession(context.deps.db, token ?? undefined, context.deps.now());
  if (!session.ok) throw errors.authentication("Sign in again.");
  return session.principal;
}

export const adminLoginRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/auth/login",
  permission: null,
  publicReason: "Checks a staff password; it is the route that establishes a credential.",
  async handler(context) {
    const body = loginSchema.parse(context.body);

    const result = await loginStaff(context.deps.db, {
      email: body.email,
      password: body.password,
      ip: context.request.ip,
      userAgent: header(context.request, "user-agent"),
      now: context.deps.now(),
    });

    switch (result.outcome) {
      case "invalid_credentials":
      case "locked_out":
      case "account_disabled":
        /*
         * ONE response for three distinct causes, and three distinct audit entries.
         *
         * The caller learns nothing about which staff addresses exist, whether an
         * account is locked, or whether it has been disabled — all of which would
         * help someone mapping PulsePay's staff. The audit trail records the real
         * reason, because that is where the security team looks.
         */
        auditFromRequest(context, {
          action:
            result.outcome === "locked_out" ? "staff.locked_out" : "staff.login_failed",
          actorType: "platform_staff",
          actorLabel: body.email,
          targetType: "staff_session",
          after: { outcome: result.outcome },
        });
        throw errors.authentication("Invalid email or password.");

      case "mfa_required":
      case "mfa_enrollment_required": {
        auditFromRequest(context, {
          action: "staff.login_succeeded",
          actorType: "platform_staff",
          actorId: `platform_staff:${result.staffId}`,
          actorLabel: body.email,
          targetType: "staff_session",
          after: {
            role: result.role,
            // Always true at this point. Recorded so the trail shows that no
            // password-only session was ever authorized.
            pendingSecondFactor: true,
            enrolmentRequired: result.outcome === "mfa_enrollment_required",
          },
        });

        return {
          ...ok({ status: result.outcome, role: result.role }),
          headers: setStaffCookie(context, result.session.token),
        };
      }
    }
  },
};

export const adminMfaSetupRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/auth/mfa/setup",
  permission: null,
  publicReason:
    "Enrols a second factor for a half-authenticated staff session, which holds no permission yet.",
  async handler(context) {
    const principal = await requireStaffSession(context);

    /*
     * A session that has ALREADY satisfied its second factor must not be able to
     * start a fresh enrolment. Otherwise an attacker holding a live session could
     * replace the legitimate operator's authenticator with their own, and the
     * account's owner would be locked out of their own console by a flow intended
     * for first-time setup. Re-enrolment is a `super_admin` reset.
     */
    if (principal.mfaEnrolled) {
      throw errors.conflict(
        "This account already has a second factor. Ask a super admin to reset it.",
      );
    }

    const challenge = await beginStaffMfaEnrolment(staffMfaDeps(context), principal.staffId);
    if ("error" in challenge) {
      throw errors.conflict("This account already has a second factor.");
    }

    // Returned exactly once and never stored in plaintext. There is no endpoint that
    // will show it again — a lost secret is a reset, not a retrieval.
    return ok({ secret: challenge.secret, uri: challenge.uri });
  },
};

export const adminMfaConfirmRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/auth/mfa/confirm",
  permission: null,
  publicReason: "Completes second-factor enrolment for a half-authenticated staff session.",
  async handler(context) {
    const body = codeSchema.parse(context.body);
    const principal = await requireStaffSession(context);

    const confirmed = await confirmStaffMfaEnrolment(
      staffMfaDeps(context),
      principal.staffId,
      body.code,
    );

    if (!confirmed.ok) {
      auditFromRequest(context, {
        action: confirmed.reason === "replayed" ? "staff.mfa_replay_detected" : "staff.mfa_failed",
        actorType: "platform_staff",
        actorId: `platform_staff:${principal.staffId}`,
        actorLabel: principal.email,
        targetType: "staff_session",
        after: { reason: confirmed.reason, phase: "enrolment" },
      });
      throw errors.authentication("That code is not valid.");
    }

    const rotated = await completeStaffMfa(
      context.deps.db,
      principal.sessionId,
      context.deps.now(),
    );
    if (!rotated) throw errors.authentication("Sign in again.");

    auditFromRequest(context, {
      action: "staff.mfa_enrolled",
      actorType: "platform_staff",
      actorId: `platform_staff:${principal.staffId}`,
      actorLabel: principal.email,
      targetType: "staff_session",
    });

    return { ...ok({ status: "authenticated" }), headers: setStaffCookie(context, rotated.token) };
  },
};

export const adminMfaRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/auth/mfa",
  permission: null,
  publicReason: "Completes the second factor for a half-authenticated staff session.",
  async handler(context) {
    const body = codeSchema.parse(context.body);
    const principal = await requireStaffSession(context);

    const verified = await verifyStaffMfaCode(staffMfaDeps(context), principal.staffId, body.code);

    if (!verified.ok) {
      /*
       * `replayed` is audited distinctly from `invalid_code`. A correct-but-reused
       * code is not a typo — it means someone captured a code and tried to spend it
       * again, which is the signature of an interception rather than a tired
       * operator.
       */
      auditFromRequest(context, {
        action: verified.reason === "replayed" ? "staff.mfa_replay_detected" : "staff.mfa_failed",
        actorType: "platform_staff",
        actorId: `platform_staff:${principal.staffId}`,
        actorLabel: principal.email,
        targetType: "staff_session",
        after: { reason: verified.reason, phase: "login" },
      });
      throw errors.authentication("That code is not valid.");
    }

    // Rotates the token: a session fixed before authentication completed must not
    // still be valid once it has.
    const rotated = await completeStaffMfa(
      context.deps.db,
      principal.sessionId,
      context.deps.now(),
    );
    if (!rotated) throw errors.authentication("Sign in again.");

    auditFromRequest(context, {
      action: "staff.mfa_verified",
      actorType: "platform_staff",
      actorId: `platform_staff:${principal.staffId}`,
      actorLabel: principal.email,
      targetType: "staff_session",
    });

    return { ...ok({ status: "authenticated" }), headers: setStaffCookie(context, rotated.token) };
  },
};

export const adminLogoutRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/auth/logout",
  permission: null,
  publicReason: "Ends a staff session; the cookie is the credential and is cleared in the response.",
  async handler(context) {
    const token = staffTokenFrom(context);
    if (token) {
      const session = await verifyStaffSession(context.deps.db, token, context.deps.now());
      if (session.ok) {
        // Revoked server-side as well as cleared client-side. A cookie deletion the
        // client ignores would otherwise leave a fully working staff session.
        await revokeStaffSession(context.deps.db, session.principal.sessionId, "logout");
        auditFromRequest(context, {
          action: "staff.logout",
          actorType: "platform_staff",
          actorId: `platform_staff:${session.principal.staffId}`,
          actorLabel: session.principal.email,
          targetType: "staff_session",
        });
      }
    }
    // Always 204, whether or not there was a session. Logout is not a place to
    // report that the caller was not signed in.
    return {
      status: 204,
      headers: { "set-cookie": clearStaffSessionCookie(context.deps.cookie) },
      body: undefined,
    };
  },
};

export const adminMeRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/me",
  permission: null,
  publicReason: "Reports the current staff session so the console knows what to render.",
  async handler(context) {
    const token = staffTokenFrom(context);
    const session = await verifyStaffSession(context.deps.db, token ?? undefined, context.deps.now());

    if (!session.ok) {
      // Data, not an error: "nobody is signed in" is the normal answer on a cold
      // page load and a 401 would make the console's own bootstrap look like a
      // failure in its logs.
      return ok({ authenticated: false });
    }

    const principal = session.principal;

    /*
     * Permissions are returned FOR RENDERING ONLY, and are empty until the second
     * factor is satisfied — so a half-authenticated session cannot even see what it
     * would be able to do. Enforcement never consults this: every admin route
     * declares its own `staffPermission` and the pipeline checks it server-side on
     * every request. A console that lied about its permissions would get a 403, not
     * access.
     */
    const permissions = principal.mfaSatisfied
      ? await staffPermissionsFor(context.deps.db, principal.role)
      : [];

    return ok({
      authenticated: true,
      staff: {
        id: principal.staffPublicId,
        email: principal.email,
        fullName: principal.fullName,
        role: principal.role,
      },
      mfa: {
        satisfied: principal.mfaSatisfied,
        enrolled: principal.mfaEnrolled,
      },
      permissions,
      session: {
        expiresAt: principal.expiresAt.toISOString(),
        absoluteExpiresAt: principal.absoluteExpiresAt.toISOString(),
      },
    });
  },
};

export const adminAuthRoutes = [
  adminLoginRoute,
  adminMfaRoute,
  adminMfaSetupRoute,
  adminMfaConfirmRoute,
  adminLogoutRoute,
  adminMeRoute,
] as const;
