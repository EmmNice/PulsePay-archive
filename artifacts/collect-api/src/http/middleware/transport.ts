/**
 * Transport security: HTTPS, CORS, and the preflight answer.
 *
 * First in the pipeline, before any credential is read. A secret key presented over
 * plaintext is already disclosed to every hop in between, and the only response that
 * does not make it worse is to refuse without looking at it — in particular without
 * a database lookup that would confirm to a network observer that the key was valid.
 */
import type { HttpSettings } from "../../config/http.js";
import { errors } from "../errors.js";
import { type Middleware, type Next, type RequestContext, SECURITY_HEADERS } from "../pipeline.js";
import { header } from "../request.js";
import { SESSION_COOKIE_NAME } from "../../auth/sessions.js";
import { STAFF_SESSION_COOKIE_NAME } from "../../admin/staffSessions.js";

/** Methods that change state and therefore need CSRF consideration. */
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function transportSecurity(settings: HttpSettings): Middleware {
  return {
    name: "transport",
    async run(context: RequestContext, next: Next) {
      const { request } = context;

      /*
       * Whether the request arrived over TLS.
       *
       * `X-Forwarded-Proto` is client-settable, so it is consulted ONLY when the
       * deployment declares it sits behind a proxy we control. Trusting it
       * unconditionally would let any caller defeat the HTTPS guard by asserting the
       * guard had already been satisfied — which is worse than not having the guard,
       * because the deployment looks protected.
       */
      const forwardedProto = settings.trustProxy
        ? header(request, "x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase()
        : undefined;
      const secure = request.secure || forwardedProto === "https";

      if (settings.requireHttps && !secure) {
        throw errors.validation(
          "This API is only available over HTTPS. The request was refused without reading " +
            "any credential it may have carried; treat that credential as disclosed and " +
            "rotate it.",
        );
      }

      const origin = header(request, "origin");

      // Preflight is answered here and never routed. It carries no credential and must
      // not reach authentication, which would reject it and break every browser client.
      if (request.method === "OPTIONS") {
        return {
          status: 204,
          headers: { ...SECURITY_HEADERS, ...corsHeaders(settings, origin) },
          body: undefined,
        };
      }

      /*
       * CSRF, for the cookie surface only.
       *
       * A session cookie is an ambient credential: the browser attaches it to any
       * request to this origin, including one triggered by a page the merchant did not
       * expect. An API key is not ambient — it has to be deliberately attached — so it
       * needs no CSRF defence and requiring one would break every server integration.
       *
       * The check is an Origin allow-list rather than a synchroniser token. Origin is
       * set by the browser and cannot be forged by page script, it is present on every
       * cross-origin state-changing request, and it needs no server-side token store.
       * A request with a cookie, an unsafe method and either no Origin or an unlisted
       * one is refused.
       */
      /*
       * BOTH cookie surfaces are covered. The staff console is the one that most
       * needs it: a cross-site request that suspends a merchant or enables a
       * currency is a far worse outcome than one that reads a payment, and the
       * staff cookie is just as ambient as the merchant one. Checking only
       * `pulse_collect_session=` would have left every admin write undefended
       * while the code read as though CSRF were handled.
       */
      const cookieHeader = header(request, "cookie") ?? "";
      const hasSessionCookie =
        cookieHeader.includes(`${SESSION_COOKIE_NAME}=`) ||
        cookieHeader.includes(`${STAFF_SESSION_COOKIE_NAME}=`);
      if (hasSessionCookie && UNSAFE_METHODS.has(request.method)) {
        if (!origin) {
          throw errors.authorization(
            "A cookie-authenticated write must carry an Origin header. If you are calling " +
              "this API from a server, use an API key instead of a session cookie.",
          );
        }
        if (!settings.allowedOrigins.includes(origin)) {
          throw errors.authorization(
            `Origin ${origin} is not permitted to make cookie-authenticated writes.`,
          );
        }
      }

      const response = await next(context);
      return {
        ...response,
        headers: { ...corsHeaders(settings, origin), ...hstsHeader(settings), ...response.headers },
      };
    },
  };
}

/**
 * HSTS, only where HTTPS is required.
 *
 * Sent in development would tell a browser to force HTTPS on `localhost`, breaking local
 * work, so it is gated on the same flag that refuses plaintext. One year with subdomains
 * included, matching the subdomain deployment the CORS notes describe. Not preloaded —
 * preload is a deliberate, irreversible registry submission, not a header default.
 */
function hstsHeader(settings: HttpSettings): Record<string, string> {
  return settings.requireHttps
    ? { "strict-transport-security": "max-age=31536000; includeSubDomains" }
    : {};
}

/**
 * CORS headers for an origin, or none at all.
 *
 * Reflects the origin only when it is on the list — never `*`, and never the
 * request's own origin unconditionally, which is `*` with extra steps and does allow
 * credentials.
 */
function corsHeaders(
  settings: HttpSettings,
  origin: string | null,
): Record<string, string> {
  if (!origin || !settings.allowedOrigins.includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers":
      "authorization, content-type, x-idempotency-key, x-collect-environment",
    "access-control-expose-headers": "x-request-id, retry-after",
    // Tells caches the response varies by origin, so a cached response for one
    // frontend is not served to another.
    vary: "Origin",
    "access-control-max-age": "600",
  };
}
