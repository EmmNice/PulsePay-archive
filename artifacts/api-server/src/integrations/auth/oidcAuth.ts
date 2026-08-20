import { randomBytes } from "crypto";

import * as client from "openid-client";
import { isProduction as isProductionEnv } from "../../env";
import { Strategy, type VerifyFunction } from "openid-client/passport";

import passport from "passport";
import session from "express-session";
import type { Express, RequestHandler } from "express";
import memoize from "memoizee";
import connectPg from "connect-pg-simple";
import { enforceAbsoluteSessionLifetime } from "../../sessionLifetime";

/**
 * The customer session cookie.
 *
 * Named `pulse_user_session` so that it is obvious from a request which audience a
 * credential belongs to. The admin capability is a separate cookie —
 * `pulse_admin_session`, scoped to /api/admin — so the two never travel together.
 */
export const USER_SESSION_COOKIE = "pulse_user_session";

/** The cookie name this used to be, kept only for the one-deploy migration shim. */
export const LEGACY_SESSION_COOKIE = "connect.sid";
import { authStorage } from "./storage";
import { pool } from "../../db";

const getOidcConfig = memoize(
  async () => {
    return await client.discovery(
      new URL(process.env.ISSUER_URL ?? "https://replit.com/oidc"),
      process.env.REPL_ID!
    );
  },
  { maxAge: 3600 * 1000 }
);

/** Minimum length for a session signing key worth having. */
const MIN_SESSION_SECRET_LENGTH = 32;

/**
 * The key every session cookie is signed with.
 *
 * This used to fall back to a fixed development placeholder when the variable
 * was absent. A deployment that forgot to set it did not fail, or warn — it
 * signed real customers' session cookies with a string committed to a
 * repository. Anyone holding that literal could mint a valid `connect.sid` for
 * any user id and be logged in as them, with no password, no OTP and no trace.
 * The same secret also keys the admin bearer token in admin-token.ts, which at
 * least had the sense to fail closed.
 *
 * So: in production this refuses to start. A payments backend that cannot
 * authenticate anyone is a visible outage; one that authenticates everyone is a
 * silent breach, and the second is strictly worse.
 *
 * Outside production a random per-process key is generated instead of using a
 * fixed literal. Sessions then do not survive a restart locally, which is a
 * minor inconvenience and removes the shared-known-secret failure mode entirely.
 */
export function resolveSessionSecret(): string {
  const configured = (process.env.SESSION_SECRET ?? "").trim();

  if (configured.length >= MIN_SESSION_SECRET_LENGTH) return configured;

  // Read production-ness at call time, not from a module-load snapshot: a check
  // that decides whether to fail closed must be verifiable by a test that can
  // set NODE_ENV, and must not be fixed by whatever the environment happened to
  // be when this module was first imported.
  const inProduction = (process.env.NODE_ENV ?? "").trim().toLowerCase() === "production";

  if (inProduction) {
    throw new Error(
      configured
        ? `SESSION_SECRET is ${configured.length} characters; at least ${MIN_SESSION_SECRET_LENGTH} are required in production. ` +
          "Refusing to start: a guessable session key lets anyone forge a logged-in session."
        : "SESSION_SECRET is not set. Refusing to start in production: without it, session cookies " +
          "would be signed with a predictable key and any session could be forged.",
    );
  }

  const ephemeral = randomBytes(32).toString("hex");
  console.warn(
    "[Session] SESSION_SECRET is unset or too short. Generated an ephemeral key for this process — " +
      "sessions will not survive a restart. Set SESSION_SECRET to a 32+ character random value.",
  );
  return ephemeral;
}

export function getSession() {
  /*
   * 30 days, matching ABSOLUTE_SESSION_LIFETIME_MS in sessionLifetime.ts.
   *
   * It was one week. With `rolling: true` a customer who opens the app most days
   * never noticed, but anyone who left it alone for eight days was signed out by the
   * cookie expiring — not by any security rule, just by a number shorter than the one
   * that actually bounds a session. Two limits for the same thing, and the tighter one
   * was the accidental one.
   *
   * The real boundaries are elsewhere and unchanged: `enforceAbsoluteSessionLifetime`
   * ends every session at 30 days whatever it does, `inactivityCheck` ends an idle one
   * sooner (24 hours in a browser), and money needs the transaction PIN regardless.
   */
  const sessionTtl = 30 * 24 * 60 * 60 * 1000; // 30 days — the absolute session cap
  const pgStore = connectPg(session);
  // Reuse the single shared pg pool from db.ts instead of creating a second
  // pool. Two pools hitting the same Neon database caused connection exhaustion
  // which made session saves hang silently and crash the Railway process.
  const sessionStore = new pgStore({
    pool,
    createTableIfMissing: true,
    ttl: sessionTtl,
    tableName: "sessions",
  });
  // The frontend (Vercel) and backend (Railway) are on different domains in production.
  // SameSite=None + Secure is REQUIRED for cross-origin credentialed cookies.
  // Trimmed comparison: NODE_ENV was literally "production " (trailing space),
  // which silently left cookies non-Secure and SameSite=Lax on a live deployment,
  // breaking the cross-origin admin portal. See env.ts.
  const isProduction = isProductionEnv;
  return session({
    /*
     * The CUSTOMER session, named for what it is.
     *
     * It was the express-session default, `connect.sid`, and it carried both
     * `userId` and the admin two-factor flags — one cookie for both audiences, which
     * is why admin capability travelled with every consumer request. The admin
     * capability now lives in `pulse_admin_session` (see admin-session.ts), scoped to
     * `Path=/api/admin`, and this one is the customer session and nothing else.
     *
     * Renaming it would normally sign every customer out. `legacySessionCookieShim`
     * in app.ts presents an existing `connect.sid` under the new name for one
     * request, so live sessions carry over and the next response re-issues them
     * correctly. Nobody is logged out by this deploy.
     */
    name: USER_SESSION_COOKIE,
    secret: resolveSessionSecret(),
    store: sessionStore,
    resave: false,          // don't write to DB on every request — only when session changes
    saveUninitialized: false,
    rolling: true,          // reset cookie expiry on every request (keeps sessions alive)
    proxy: true,            // trust Railway's reverse proxy for secure cookie detection
    cookie: {
      httpOnly: true,
      secure: isProduction,           // HTTPS required for SameSite=None
      sameSite: isProduction ? ("none" as const) : ("lax" as const),
      maxAge: sessionTtl,
      // Never set `domain` — it breaks cross-site cookies
    },
  });
}

function updateUserSession(
  user: any,
  tokens: client.TokenEndpointResponse & client.TokenEndpointResponseHelpers
) {
  user.claims = tokens.claims();
  user.access_token = tokens.access_token;
  user.refresh_token = tokens.refresh_token;
  user.expires_at = user.claims?.exp;
}

async function upsertUser(claims: any) {
  await authStorage.upsertUser({
    id: claims["sub"],
    email: claims["email"],
    firstName: claims["first_name"],
    lastName: claims["last_name"],
    profileImageUrl: claims["profile_image_url"],
  });
}

async function checkUserSuspension(userId: string) {
  const { db } = await import("../../db");
  const { users } = await import("@workspace/db");
  const { eq } = await import("drizzle-orm");
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  return user?.isSuspended || false;
}

export async function setupAuth(app: Express) {
  app.set("trust proxy", 1);
  app.use(getSession());
  app.use(passport.initialize());
  app.use(passport.session());
  /*
   * Bound how long any one session may live, regardless of activity.
   *
   * Mounted after passport so `session.passport.user` is visible, and before any
   * route so an over-age session is refused before it can do anything. `rolling`
   * above keeps an active session alive indefinitely, which is deliberate for
   * usability but leaves a stolen cookie valid forever if it is used weekly —
   * see sessionLifetime.ts.
   */
  app.use(enforceAbsoluteSessionLifetime);

  passport.serializeUser((user: any, cb) => {
    cb(null, JSON.stringify(user));
  });
  passport.deserializeUser((user: string, cb) => {
    try {
      cb(null, JSON.parse(user));
    } catch (e) {
      cb(e);
    }
  });

  // OIDC is only active when REPL_ID is set, i.e. this deployment has an OIDC
  // identity provider configured (ISSUER_URL/REPL_ID).
  // On Railway / any other cloud where that is unset, local auth handles everything.
  if (!process.env.REPL_ID) {
    console.log("[Auth] OIDC provider not configured — local auth only.");
    app.get("/api/login", (_req, res) => res.redirect("/login"));
    app.get("/api/callback", (_req, res) => res.redirect("/login"));
    app.get("/api/logout", (req, res) => {
      req.logout(() => res.redirect("/login"));
    });
    return;
  }

  const config = await getOidcConfig();

  const verify: VerifyFunction = async (
    tokens: client.TokenEndpointResponse & client.TokenEndpointResponseHelpers,
    verified: passport.AuthenticateCallback
  ) => {
    const user = {};
    updateUserSession(user, tokens);
    await upsertUser(tokens.claims());
    verified(null, user);
  };

  const registeredStrategies = new Set<string>();

  const ensureStrategy = (domain: string) => {
    const strategyName = `oidcauth:${domain}`;
    if (!registeredStrategies.has(strategyName)) {
      const callbackURL = `https://${domain}/api/callback`;
      const strategy = new Strategy(
        { name: strategyName, config, scope: "openid email profile offline_access", callbackURL },
        verify
      );
      passport.use(strategy);
      registeredStrategies.add(strategyName);
    }
  };

  app.get("/api/login", (req, res, next) => {
    ensureStrategy(req.hostname);
    passport.authenticate(`oidcauth:${req.hostname}`, {
      prompt: "login consent",
      scope: ["openid", "email", "profile", "offline_access"],
      successReturnToOrRedirect: "/",
      failureRedirect: "/api/login",
    })(req, res, next);
  });

  app.get("/api/callback", async (req, res, next) => {
    ensureStrategy(req.hostname);
    passport.authenticate(`oidcauth:${req.hostname}`, async (err: any, user: any) => {
      if (err || !user) return res.redirect("/api/login");
      const isSuspended = await checkUserSuspension(user.claims?.sub);
      if (isSuspended) {
        req.logout(() => res.redirect("/login?error=suspended"));
        return;
      }
      req.logIn(user, (err) => {
        if (err) return res.redirect("/api/login");
        res.redirect("/");
      });
    })(req, res, next);
  });

  app.get("/api/logout", (req, res) => {
    req.logout(() => {
      res.redirect(
        client.buildEndSessionUrl(config, {
          client_id: process.env.REPL_ID!,
          post_logout_redirect_uri: `${req.protocol}://${req.hostname}`,
        }).href
      );
    });
  });
}

export const isAuthenticated: RequestHandler = async (req, res, next) => {
  const user = req.user as any;
  if (!req.isAuthenticated() || !user.expires_at) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const now = Math.floor(Date.now() / 1000);
  if (now <= user.expires_at) return next();
  const refreshToken = user.refresh_token;
  if (!refreshToken) {
    res.status(401).json({ message: "Unauthorized" });
    return;
  }
  try {
    const config = await getOidcConfig();
    const tokenResponse = await client.refreshTokenGrant(config, refreshToken);
    updateUserSession(user, tokenResponse);
    return next();
  } catch {
    res.status(401).json({ message: "Unauthorized" });
  }
};
