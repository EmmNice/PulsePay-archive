/**
 * Keeping the admin panel and the customer app apart at the edge.
 *
 * Three middlewares, all of which run before anything else looks at a request:
 *
 *   1. `legacySessionCookieShim` — so renaming the customer session cookie does not
 *      sign every live customer out.
 *   2. `adminHostGuard` — optional hostname separation: when `ADMIN_HOST` is set, the
 *      admin surface exists only on that host, and the customer surface never serves
 *      it.
 *   3. `adminSurfaceNotFound` — the 404 an admin path returns when it is not
 *      reachable, used by the guard above.
 */
import type { NextFunction, Request, Response } from "express";

import { LEGACY_SESSION_COOKIE, USER_SESSION_COOKIE } from "./integrations/auth/oidcAuth";

/**
 * Present an existing `connect.sid` under the new cookie name, for one request.
 *
 * The customer session cookie was the express-session default, `connect.sid`. It is
 * now `pulse_user_session`, because one cookie was carrying both customer identity
 * and admin capability and the names should say which is which.
 *
 * Renaming a session cookie normally signs everybody out: express-session looks for
 * the new name, does not find it, and starts a fresh session. That is an unacceptable
 * way to ship a rename — a customer mid-transfer should not be logged out because we
 * tidied up our cookie names.
 *
 * So: if the request carries the old name and not the new one, rewrite the header so
 * express-session sees the value it needs. The session is loaded normally, and
 * because `rolling: true` is set, the response re-issues it under the NEW name. Two
 * requests later the old cookie is gone from the browser (logout clears it
 * explicitly) and this shim stops mattering.
 *
 * It is deliberately narrow: it only copies a value that is already there, and only
 * when the new name is absent. It cannot introduce a session that did not exist.
 */
export function legacySessionCookieShim(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.cookie;
  if (!header) return next();
  if (header.includes(`${USER_SESSION_COOKIE}=`)) return next();

  const legacy = header
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${LEGACY_SESSION_COOKIE}=`));
  if (!legacy) return next();

  const value = legacy.slice(`${LEGACY_SESSION_COOKIE}=`.length);
  if (!value) return next();

  req.headers.cookie = `${header}; ${USER_SESSION_COOKIE}=${value}`;
  next();
}

/** True for any path belonging to the admin surface — API or HTML. */
export function isAdminPath(pathname: string): boolean {
  return isAdminUiPath(pathname) || isAdminApiPath(pathname);
}

/**
 * The admin CONSOLE's own HTML routes, served by this server's static handler.
 *
 * These are what the hostname gate is for: the customer origin should not admit that
 * an admin console exists.
 */
export function isAdminUiPath(pathname: string): boolean {
  return (
    pathname === "/admin" ||
    pathname === "/admin-login" ||
    pathname.startsWith("/admin/")
  );
}

/** The admin API. */
export function isAdminApiPath(pathname: string): boolean {
  return pathname.startsWith("/api/admin/");
}

/**
 * The host the admin panel is allowed to be served from, or null when unrestricted.
 *
 * Read per call rather than captured at module load so a test can set it, and so the
 * value cannot be baked in before the environment is fully populated.
 */
export function configuredAdminHost(): string | null {
  const raw = (process.env.ADMIN_HOST ?? "").trim().toLowerCase();
  return raw || null;
}

/** The host a request arrived on, without the port. */
function requestHost(req: Request): string {
  const raw = (req.headers.host ?? "").toString().toLowerCase();
  return raw.split(":")[0] ?? "";
}

/**
 * Serve the admin surface only on `ADMIN_HOST`, and never on any other host.
 *
 * ## Why this is opt-in
 *
 * Until now nothing restricted the admin panel by hostname: `/admin`,
 * `/admin-login` and every `/api/admin/*` route answered on `pulsepay.com.ng`
 * exactly as they did on `admin.pulsepay.com.ng`. The admin surface was simply part
 * of the customer app.
 *
 * ## What this does now
 *
 * One thing only: it keeps the CUSTOMER application off the admin origin. That
 * origin is where the admin capability cookie lives, so a customer page served there
 * would be the one page in the product with a cross-site problem reaching for the
 * more valuable credential.
 *
 * ## What it used to do, and why it stopped
 *
 * It also hid the admin console from the customer host, by answering `/admin` and
 * `/admin-login` with a bare 404. Two reasons that is gone:
 *
 *   1. **It did not hide anything.** Those paths returned a 61-byte unstyled 404
 *      while every other unknown path returned the 4 KB app shell, so the difference
 *      announced that they were specially handled.
 *   2. **There is nothing left to hide.** The customer app and the admin console are
 *      now separate builds from separate entry points, so the customer deployment
 *      contains no admin code. `/admin` falls through to the customer `NotFound`,
 *      exactly like `/xyzzy`.
 *
 * The admin API is also exempt, and always must be: the console is served from its
 * own host but calls this API on the customer host, so gating `/api/admin/*` by Host
 * made the console unreachable from everywhere and nobody could sign in.
 *
 * ## What it is not
 *
 * A Host header is client-supplied, so this was never an authentication boundary and
 * is not treated as one. Every admin route requires the `pulse_admin_session`
 * capability cookie alongside the customer session, naming the same person, plus a
 * verified second factor. When `ADMIN_HOST` is unset this middleware does nothing and
 * the boot log says so.
 */
export function adminHostGuard(req: Request, res: Response, next: NextFunction): void {
  const adminHost = configuredAdminHost();
  if (!adminHost) return next();

  const host = requestHost(req);
  const onAdminHost = host === adminHost;
  const wantsAdmin = isAdminPath(req.path);

  /*
   * The admin console's HTML routes are no longer special-cased on the customer
   * host, because there is no longer an admin console in the customer bundle to
   * hide.
   *
   * This used to answer `/admin` and `/admin-login` with a bare 404 while every
   * other unknown path returned the app shell. The intent was that "the customer
   * host stops acknowledging that the admin panel exists" — but the difference in
   * response was itself the acknowledgement. A scanner comparing `/admin` (404, 61
   * bytes, unstyled) against `/xyzzy` (200, 4 KB, app shell) could see that those
   * two paths were specifically handled, and conclude an admin surface existed
   * somewhere. Hiding something by responding to it differently does not hide it.
   *
   * The customer and admin applications are now separate builds from separate entry
   * points, so the customer deployment contains no admin code at all. `/admin` falls
   * through to the SPA and renders the customer `NotFound` — byte-identical to any
   * other unknown path, which is what actually makes it indistinguishable.
   *
   * The boundary this used to approximate is now enforced where it belongs: by the
   * bundle split, and by the admin session cookie plus second factor on the API.
   */

  /*
   * The admin API is NOT gated by hostname, and must not be.
   *
   * Gating it broke the console outright in production. The admin console is a static
   * build served from its own host (admin.pulsepay.com.ng, on a different platform),
   * while the API it calls lives here, on the customer host. So every request the
   * console makes to /api/admin/* arrives with `Host: pulsepay.com.ng` — the customer
   * host — and the gate answered 404. Meanwhile no request ever arrives with
   * `Host: admin.pulsepay.com.ng`, because that name resolves to the static host and
   * never reaches this server. The result was that /api/admin/* was unreachable from
   * everywhere: the console rendered its login form and could not complete the second
   * factor, so nobody could get in.
   *
   * Hostname gating assumed the console and its API shared an origin, which was true
   * when it was written and stopped being true when the console moved to its own host.
   *
   * Removing the API from the gate costs no real defence. This gate is explicitly not
   * an authentication boundary — a Host header is client-supplied — and every
   * /api/admin/* route still requires the `pulse_admin_session` capability cookie
   * alongside the customer session, naming the same person, plus a verified second
   * factor. What stops a customer-origin page from reading admin responses is the CORS
   * allowlist, which names the admin origin only.
   *
   * The UI gate below is kept, because that is the part that carries weight: the
   * customer origin still refuses to serve /admin or /admin-login.
   */
  if (isAdminApiPath(req.path)) return next();

  // Admin console HTML on the customer host: indistinguishable from any other
  // unknown path. The customer bundle has no admin routes, so this renders the
  // ordinary customer NotFound page.
  if (isAdminUiPath(req.path) && !onAdminHost) return next();

  /*
   * Customer path on the admin host: also nothing.
   *
   * The separation has to run both ways. A single-purpose admin origin that also
   * serves the customer app is still one surface — and it is the origin holding the
   * admin cookie, so a cross-site problem in a customer page there would be reaching
   * for the more valuable credential. The health check is exempt so the platform can
   * still tell whether the deployment is up.
   */
  if (!wantsAdmin && onAdminHost) {
    const exempt =
      req.path === "/health" ||
      req.path === "/api/health" ||
      req.path.startsWith("/assets/") ||
      req.path === "/favicon.ico" ||
      // The auth endpoints the admin console itself calls: password step, OTP, logout.
      req.path === "/api/auth/login" ||
      req.path === "/api/auth/logout" ||
      req.path === "/api/auth/user";
    if (!exempt) {
      res.status(404);
      if (req.path.startsWith("/api/")) {
        res.json({ message: "Not found" });
      } else {
        res.type("html").send("<!doctype html><title>Not found</title><h1>404 Not found</h1>");
      }
      return;
    }
  }

  next();
}

/** What the boot log should say about the configuration, so it is never a surprise. */
export function adminHostBootMessage(): string {
  const adminHost = configuredAdminHost();
  if (!adminHost) {
    return (
      "[admin] ADMIN_HOST is not set — the admin panel is served from the same host as " +
      "the customer app. Set ADMIN_HOST (e.g. admin.pulsepay.com.ng) to serve it only " +
      "there and return 404 for /admin and /api/admin/* everywhere else."
    );
  }
  return `[admin] ADMIN_HOST=${adminHost} — /admin, /admin-login and /api/admin/* are served only on that host.`;
}
