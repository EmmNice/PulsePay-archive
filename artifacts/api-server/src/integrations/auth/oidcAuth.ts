import { randomBytes } from "crypto";

import { isProduction as isProductionEnv } from "../../env";

import passport from "passport";
import session from "express-session";
import type { Express, RequestHandler } from "express";
import connectPg from "connect-pg-simple";
import { enforceAbsoluteSessionLifetime } from "../../sessionLifetime";

export const USER_SESSION_COOKIE = "pulse_user_session";

export const LEGACY_SESSION_COOKIE = "connect.sid";
import { pool } from "../../db";

const MIN_SESSION_SECRET_LENGTH = 32;

let ephemeralSessionSecret: string | null = null;

export function resolveSessionSecret(): string {
  const configured = (process.env.SESSION_SECRET ?? "").trim();

  if (configured.length >= MIN_SESSION_SECRET_LENGTH) return configured;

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

  /*
   * One ephemeral key per process, not per call. `bearerSessionShim` calls this on every
   * request to sign the cookie it injects; a fresh key each time never matched the key the
   * session middleware was built with, so every bearer (mobile) request was unauthenticated
   * on any deployment running without SESSION_SECRET.
   */
  if (ephemeralSessionSecret) return ephemeralSessionSecret;
  const ephemeral = randomBytes(32).toString("hex");
  ephemeralSessionSecret = ephemeral;
  console.warn(
    "[Session] SESSION_SECRET is unset or too short. Generated an ephemeral key for this process — " +
      "sessions will not survive a restart. Set SESSION_SECRET to a 32+ character random value.",
  );
  return ephemeral;
}

export function getSession() {
  const sessionTtl = 30 * 24 * 60 * 60 * 1000;
  const pgStore = connectPg(session);
  const sessionStore = new pgStore({
    pool,
    createTableIfMissing: true,
    ttl: sessionTtl,
    tableName: "sessions",
  });
  const isProduction = isProductionEnv;
  return session({
    name: USER_SESSION_COOKIE,
    secret: resolveSessionSecret(),
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    proxy: true,
    cookie: {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? ("none" as const) : ("lax" as const),
      maxAge: sessionTtl,
    },
  });
}

export async function setupAuth(app: Express) {
  app.set("trust proxy", 1);
  app.use(getSession());
  app.use(passport.initialize());
  app.use(passport.session());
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

  /*
   * PulsePay has no single sign-on. Every customer registers and signs in with the PulsePay email,
   * password and PIN flow (localAuth.ts). This used to register a Replit OIDC provider whenever
   * REPL_ID was set — a second, unadvertised way to create and enter accounts, with no password,
   * that also bypassed the registration gate. It is gone; these legacy URLs only send people to the
   * real sign-in page. Staff sign in through the separate staff console (staff/), not here.
   */
  if (process.env.REPL_ID) {
    console.warn("[Auth] REPL_ID is set but OIDC sign-in is disabled: PulsePay supports PulsePay accounts only.");
  }
  app.get("/api/login", (_req, res) => res.redirect("/login"));
  app.get("/api/callback", (_req, res) => res.redirect("/login"));
  app.get("/api/logout", (req, res) => {
    req.logout(() => res.redirect("/login"));
  });
}

/** Retained for import compatibility. With no OIDC sign-in, nothing it accepted can exist. */
export const isAuthenticated: RequestHandler = async (_req, res) => {
  res.status(401).json({ message: "Unauthorized" });
};
