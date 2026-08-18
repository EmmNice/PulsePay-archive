/**
 * Authentication: an API key or a session cookie becomes an `Actor`.
 *
 * Both credential types are accepted because both surfaces are real — server
 * integrations hold keys, the three frontends hold sessions — but exactly ONE is used
 * per request. A request presenting both is refused rather than silently preferring
 * one: whichever we picked, the caller believes the other is in force, and if they
 * carry different privileges the effective privilege is a coin flip decided by our
 * implementation order.
 *
 * Everything here defers to Phase 3. `verifyApiKey` and `verifySession` already own
 * the hard parts — the shape check before any database hit, the timing-safe
 * comparison, the environment gate, the password-change invalidation. This middleware
 * carries those decisions to the edge; it does not re-make them.
 */
import { parseBearerToken, verifyApiKey } from "../../auth/apiKeys.js";
import { SESSION_COOKIE_NAME, actorFor, verifySession } from "../../auth/sessions.js";
import {
  STAFF_SESSION_COOKIE_NAME,
  type StaffSessionFailure,
  actorForStaff,
  touchStaffSession,
  verifyStaffSession,
} from "../../admin/staffSessions.js";
import { loadStaffMatrix } from "../../rbac/staffPermissions.js";
import { errors } from "../errors.js";
import type { Middleware, Next, RequestContext } from "../pipeline.js";
import { header, headerRepeated } from "../request.js";

/**
 * Parse a `Cookie` header.
 *
 * Only the first occurrence of a name is honoured. A duplicate cookie name is a
 * classic confusion trick — a subdomain can set a second `pulse_collect_session` and
 * whichever the server reads last wins — so the first is taken and the rest ignored,
 * matching how browsers order more-specific cookies first.
 */
export function parseCookies(raw: string | null): ReadonlyMap<string, string> {
  const cookies = new Map<string, string>();
  if (!raw) return cookies;
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name.length === 0 || cookies.has(name)) continue;
    cookies.set(name, value);
  }
  return cookies;
}

export const authenticate: Middleware = {
  name: "authenticate",
  async run(context: RequestContext, next: Next) {
    const { request, route, deps } = context;

    const cookies = parseCookies(header(request, "cookie"));
    const bearer = parseBearerToken(header(request, "authorization"));
    const sessionToken = cookies.get(SESSION_COOKIE_NAME) ?? null;
    const staffToken = cookies.get(STAFF_SESSION_COOKIE_NAME) ?? null;

    if (headerRepeated(request, "authorization")) {
      // Two Authorization headers. A proxy in the path may forward either; refusing is
      // the only answer that does not depend on which one it chose.
      throw errors.authentication("More than one Authorization header was presented.");
    }

    /*
     * EXACTLY ONE CREDENTIAL. Three sources now, so the rule is stated by counting
     * rather than by a pair of comparisons that would have to be extended again for
     * a fourth.
     *
     * The reason is unchanged and applies with more force to the staff cookie: if a
     * caller presents two credentials, whichever we pick means they believe the
     * other is in force, and the effective privilege becomes a property of our
     * implementation order. A browser holding both a merchant session and a staff
     * session — an operator who also has a test merchant account, which is
     * completely normal — must not have the answer depend on which cookie we look
     * for first.
     */
    const presented = [bearer, sessionToken, staffToken].filter((value) => value !== null);
    if (presented.length > 1) {
      throw errors.authentication(
        "More than one credential was presented. Send exactly one: an API key, a " +
          "dashboard session, or a staff session.",
      );
    }

    if (presented.length === 0) {
      if (route.permission === null && !route.staffPermission) {
        // A declared-public route. `publicReason` is mandatory on such a route, so this
        // branch cannot be reached by forgetting to set a permission.
        return next(context);
      }
      throw errors.authentication("No credential was provided.");
    }

    if (staffToken) {
      const staffSession = await verifyStaffSession(deps.db, staffToken, deps.now());
      if (!staffSession.ok) {
        throw errors.authentication(staffSessionFailureMessage(staffSession.reason));
      }

      /*
       * The permission set is resolved once, here, from the matrix — so a single
       * request cannot observe two different answers if the cache expires
       * mid-flight, and so `authorizeStaff` stays a pure function over the actor.
       */
      const matrix = await loadStaffMatrix(deps.db);
      const actor = actorForStaff(staffSession.principal, matrix);

      // Idle-clock renewal, on the background queue for the same reason as
      // `last_used_at`: session bookkeeping must not add latency to the request it
      // describes, and must not fail it either.
      deps.background.run(async () => {
        await touchStaffSession(deps.db, staffSession.principal.sessionId, deps.now());
      });

      return next({ ...context, actor });
    }

    if (bearer) {
      const result = await verifyApiKey(deps.db, {
        secret: bearer,
        deploymentEnvironment: deps.environment,
        pepper: deps.apiKeyPepper,
        now: deps.now(),
      });

      if (!result.ok) {
        /*
         * An environment mismatch is the one failure given its own code.
         *
         * It is the commonest integration mistake — a test key against the live host —
         * and the answer "authentication failed" sends an integrator hunting for a
         * revoked key. Every other failure reason collapses into one message, so a
         * caller cannot distinguish "no such key" from "revoked" from "expired" and use
         * the API as an oracle.
         */
        if (result.reason === "environment_mismatch") {
          throw errors.environmentMismatch(result.message);
        }
        throw errors.authentication(result.message);
      }

      /*
       * Not awaited, but TRACKED. `last_used_at` is convenience metadata: an UPDATE on it
       * must not add latency to every authenticated request, and its failure must not fail
       * a payment. Handing it to `background` rather than floating it means a shutdown can
       * wait for it instead of racing the connection close.
       */
      deps.background.run(async () => {
        const { touchApiKey } = await import("../../auth/apiKeys.js");
        await touchApiKey(deps.db, result.apiKeyId);
      });

      return next({ ...context, actor: result.actor });
    }

    const session = await verifySession(deps.db, sessionToken, deps.now());
    if (!session.ok) {
      throw errors.authentication(sessionFailureMessage(session.reason));
    }

    /*
     * `actorFor` throws when the environment is production and the business is not
     * live-enabled. That is an authorization state rather than an authentication one —
     * the session is genuine — so it is translated instead of surfacing as a 401 that
     * would make a merchant think their login broke.
     */
    try {
      return next({ ...context, actor: actorFor(session.principal, deps.environment) });
    } catch (thrown) {
      throw errors.authorization(
        "This business is not enabled for live access yet. Complete verification to " +
          "use the production environment.",
      );
    }
  },
};

/**
 * One message per session failure, chosen for what the user can do about it.
 *
 * These are safe to distinguish because the caller already holds the session — unlike
 * API keys, there is no enumeration to protect against, and "your password changed"
 * versus "your session expired" are genuinely different next actions.
 */
function sessionFailureMessage(reason: string): string {
  switch (reason) {
    case "expired":
      return "This session has expired. Sign in again.";
    case "revoked":
      return "This session was signed out.";
    case "password_changed":
      return "The password changed after this session was issued. Sign in again.";
    case "user_disabled":
      return "This account is disabled.";
    default:
      return "This session is not valid. Sign in again.";
  }
}


/**
 * One message per staff session failure.
 *
 * All of them are the same 401 to the caller; the wording differs only in what it
 * tells the operator to do next. Nothing here discloses whether an account exists
 * — every path a stranger can reach says the same thing — but a genuine operator
 * whose session expired should not be left wondering whether the console is broken.
 */
function staffSessionFailureMessage(reason: StaffSessionFailure): string {
  switch (reason) {
    case "expired":
      return "This staff session has expired. Sign in again.";
    case "revoked":
      return "This staff session was ended. Sign in again.";
    case "staff_disabled":
      return "This staff account is not active.";
    case "password_changed":
      return "The password for this account changed, so earlier sessions were ended. Sign in again.";
    default:
      // `missing` and `unknown` collapse together: an unrecognised token and an
      // absent one must be indistinguishable, or the response confirms that a
      // guessed token existed.
      return "This staff session is not valid. Sign in again.";
  }
}
