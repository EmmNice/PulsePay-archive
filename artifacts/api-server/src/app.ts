import express, { type Express } from "express";
import { createServer } from "http";
import fs from "fs";
import path from "path";
import { logger } from "./lib/logger";
import { registerRoutes } from "./routes/routes";
import { serveStatic } from "./static";
import {
  generalApiLimiter,
  securityHeaders,
  inactivityCheck,
  adminPortalKeyGuard,
} from "./security";
import { runMigrations } from "./migrate_security";
import { runProviderRenameMigrations } from "./migrate_provider_rename";
import { runRevenueMarginMigrations } from "./migrate_revenue_margin";

// ── Global crash guards ───────────────────────────────────────────────────────
process.on("unhandledRejection", (reason: any) => {
  logger.error({ err: reason }, "[FATAL GUARD] Unhandled promise rejection — process kept alive");
});

process.on("uncaughtException", (err: Error) => {
  logger.error({ err }, "[FATAL GUARD] Uncaught exception — process kept alive");
});

const app: Express = express();
const httpServer = createServer(app);

// Trust the first proxy layer (required for correct IP in rate limiters on Replit)
app.set("trust proxy", 1);

// ── Cross-Origin Resource Sharing ─────────────────────────────────────────────
const _hardcodedOrigins = new Set([
  "https://pulsepay.com.ng",
  "https://www.pulsepay.com.ng",
  "https://admin.pulsepay.com.ng",
]);

const _envOrigins = (process.env.CORS_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
_envOrigins.forEach((o) => _hardcodedOrigins.add(o));

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  if (_hardcodedOrigins.has(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin)) return true;
  if (/^https?:\/\/localhost(:\d+)?$/.test(origin)) return true;
  // Allow all Replit dev domains
  if (origin.includes(".replit.dev") || origin.includes(".picard.replit.dev")) return true;
  return false;
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin!);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Requested-With,X-User-ID,X-Admin-Token");
    res.setHeader("Vary", "Origin");
  }
  if (req.method === "OPTIONS") { res.status(204).end(); return; }
  next();
});

// rawBody capture for webhook signature verification
declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    limit: "12mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

// Defensive HTTP headers
app.use(securityHeaders);

// General API rate limit
app.use("/api/", generalApiLimiter);

// Boot: run migrations + register all routes + serve frontend in production
(async () => {
  // Provider-neutral column renames MUST run before anything else touches the
  // schema — see migrate_provider_rename.ts for why. Failing here is loud
  // because continuing would leave the ledger reading a non-existent column.
  try {
    await runProviderRenameMigrations();
  } catch (e) {
    logger.error({ err: e }, "Provider rename migration FAILED — ledger columns may be inconsistent");
  }
  // Revenue margin columns + fee-engine tables. Deploys do not run
  // `drizzle-kit push`, so these must be ensured here or the transfer path
  // writes to columns that do not exist. Logged loudly for the same reason.
  try {
    await runRevenueMarginMigrations();
  } catch (e) {
    logger.error({ err: e }, "Revenue margin migration FAILED — transfer fee logging may be broken");
  }
  try {
    await runMigrations();
  } catch (e) {
    logger.warn({ err: e }, "Startup migrations failed (non-fatal)");
  }
  await registerRoutes(httpServer, app);

  // ── Unmatched /api/* must fail as JSON, never as the SPA HTML shell ─────────
  // serveStatic() installs a catch-all that returns index.html for ANY unhandled
  // request. For an API path that meant a typo'd or removed endpoint answered
  // "200 OK" with `<!DOCTYPE html>`, so clients hit a JSON parse error instead of
  // a clean 404 — painful to diagnose from a mobile app. Registered here, after
  // every real route, so only genuinely unknown /api paths reach it.
  app.use("/api", (_req, res) => {
    res.status(404).json({ message: "Endpoint not found" });
  });
  // Serve the React frontend whenever the dist/public directory exists.
  // Checking the directory (rather than NODE_ENV) is more reliable because
  // Railway does not automatically set NODE_ENV=production — it must be
  // declared explicitly, and omitting it caused "Cannot GET /" in production.
  const distPublic = path.resolve(__dirname, "public");
  if (fs.existsSync(distPublic)) {
    serveStatic(app);
    logger.info({ distPublic }, "Serving static frontend");
  } else {
    logger.info("No dist/public found — skipping static serving (dev mode)");
  }
})();

export { app, httpServer };
export default app;
