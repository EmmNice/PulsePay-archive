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

export const USER_SESSION_COOKIE = "pulse_user_session";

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

const MIN_SESSION_SECRET_LENGTH = 32;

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

  const ephemeral = randomBytes(32).toString("hex");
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
