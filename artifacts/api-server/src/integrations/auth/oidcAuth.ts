import * as client from "openid-client";
import { isProduction as isProductionEnv } from "../../env";
import { Strategy, type VerifyFunction } from "openid-client/passport";

import passport from "passport";
import session from "express-session";
import type { Express, RequestHandler } from "express";
import memoize from "memoizee";
import connectPg from "connect-pg-simple";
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

export function getSession() {
  const sessionTtl = 7 * 24 * 60 * 60 * 1000; // 1 week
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
    secret: process.env.SESSION_SECRET ?? "pulsepay-dev-secret-change-in-prod",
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

  // OIDC is only active when REPL_ID is set (Replit dev environment).
  // On Railway / any other cloud, REPL_ID is not set and local auth handles everything.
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
