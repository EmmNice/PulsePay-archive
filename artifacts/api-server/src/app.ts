import express, { type Express } from "express";
import compression from "compression";
import { requestTiming } from "./requestTiming";
import { isDevelopment, RAW_NODE_ENV, NODE_ENV as NORMALISED_NODE_ENV, nodeEnvHasWhitespace, productionInferredFromPlatform, testModeRequestedButRefused } from "./env";
import { createServer } from "http";
import fs from "fs";
import path from "path";
import { logger } from "./lib/logger";
import { registerWellKnownRoutes } from "./deepLinks/wellKnownRoute";
import { registerClientErrorRoute } from "./clientErrors";
import { runPushDevicesMigration } from "./migrate_push_devices";
import { runEmailOutboxMigration } from "./migrate_email_outbox";
import { runPndMigration } from "./migrate_pnd";
import { runHighValueMigration } from "./migrate_high_value";
import { runBillProviderMigration } from "./migrate_bill_provider";
import { runReconciliationMigration } from "./migrate_reconciliation";
import { runMeterTokenMigration } from "./migrate_meter_token";
import { runBroadcastMigration } from "./migrate_broadcasts";
import { runEmailBroadcastMigration } from "./migrate_email_broadcasts";
import { runEmailModuleMigration } from "./migrate_email_module";
import { drainOutbox, pollReceipts, pruneSentOutbox } from "./notifications/worker";
import { drainSupportNotificationIntents } from "./support/liveChat/notificationWorker";
import { drainEmailOutbox, pruneSentEmailOutbox } from "./email/worker";
import { drainRestrictionSync } from "./pnd";
import { sweepHighValue } from "./risk/highValue";
import { scheduleJob } from "./cron-utils";
import { reconcilePendingUpgrades } from "./kycUpgradeReconciler";
import { runFinWatch } from "./fin/watch";
import { runMoneyManagerSweep } from "./moneyManager/sweep";
import { runPreDebitSweep } from "./subscriptions/preDebit";
import { runDueAutoFunding } from "./vault/autoFund";
import { notifyAutoFundOutcomes } from "./vault/autoFundNotify";
import { notifyAdminsTransferNeedsRefund, registerRoutes } from "./routes/routes";
import { serveStatic } from "./static";
import { terminalErrorHandler } from "./http-errors";
import {
  generalApiLimiter,
  webhookLimiter,
  securityHeaders,
} from "./security";
import { runMigrations } from "./migrate_security";
import { runCardPciMigration } from "./migrate_card_pci";
import { runDobEncryptionMigration } from "./migrate_dob_encryption";
import { runProviderRenameMigrations } from "./migrate_provider_rename";
import { runVirtualAccountProviderMigration } from "./migrate_virtual_account_provider";
import { runProviderTierMigration } from "./migrate_provider_tier";
import { runAccountUniquenessMigration } from "./migrate_account_uniqueness";
import { ensureCreditQuarantineTable } from "./migrate_credit_quarantine";
import { cloudflareClientIp } from "./clientAddress";
import { ensureTransactionOriginsTable } from "./migrate_transaction_origins";
import { ensureSupportUploadsTable } from "./migrate_support_uploads";
import { ensureDoubleEntryLedger } from "./migrate_double_entry_ledger";
import { runLedgerBackfill } from "./ledgerBackfill";
import { verifyLiveLedger, describeVerification } from "./ledgerVerify";
import { runPerformanceIndexMigration } from "./migrate_performance_indexes";
import { runCardFxMigrations } from "./migrate_card_fx";
import { runSwervMigrations } from "./migrate_swerv";
import { runCardReconciliationMigrations } from "./migrate_card_reconciliation";
import { runWalletDriftMigrations } from "./migrate_wallet_drift";
import { runLedgerIncidentMigrations } from "./migrate_ledger_incidents";
import { runLedgerAuthorityMigration } from "./migrate_ledger_authority";
import { runVasPrepaidMigration } from "./migrate_vas_prepaid";
import { runTransferReferenceMigration } from "./migrate_transfer_reference";
import { runOnboardingMigrations } from "./migrate_onboarding";
import { runRevenueMarginMigrations } from "./migrate_revenue_margin";
import { runFlatPricingMigration } from "./migrate_flat_pricing";
import { runPricingBracketsMigration } from "./migrate_pricing_brackets";
import { runSupportTicketMigration } from "./migrate_support_tickets";
import { runSupportEmailMigration } from "./migrate_support_email";
import { runIdempotencyMigration } from "./migrate_idempotency";
import { runFraudMigration } from "./migrate_fraud";
import { runActivityFlagsMigration } from "./migrate_activity_flags";
import { runWalletIntegrityMigration } from "./migrate_wallet_integrity";
import { runStatementVerificationMigration } from "./migrate_statement_verification";
import { diagnoseBootFailure } from "./dbConfig";
import { adminHostBootMessage, adminHostGuard, legacySessionCookieShim } from "./admin-isolation";
import { bearerSessionShim } from "./bearerSession";
import { csrfOriginGuard } from "./csrfOriginGuard";
import { runRefreshTokensMigration } from "./migrate_refresh_tokens";
import { runDeviceModelMigration } from "./migrate_device_model";
import { runPurgeUtilityDiscountsMigration } from "./migrate_purge_utility_discounts";
import { runPerBillerFeesMigration } from "./migrate_per_biller_fees";
import { runSubscriptionDunningMigration } from "./migrate_subscription_dunning";
import { runLimitUpgradeMigration } from "./migrate_limit_upgrade";
import { runAccountSecurityMigration } from "./migrate_account_security";
import { runIdentityVaultMigration } from "./migrate_identity_vault";
import { reconcileFacialSessions } from "./identity/facialEnrollmentService";
import { purgeExpiredIdentityData } from "./identity/identityRetention";
import { sweepMissingBvnConfirmations } from "./identity/identityVault";
import { runReferralCashMigration } from "./migrate_referral_cash";
import { runBiometricLoginMigration } from "./migrate_biometric_login";
import { runTxnBiometricMigration } from "./migrate_txn_biometric";
import { runRequestSigningMigration } from "./migrate_request_signing";
import { runWebauthnMigration } from "./migrate_webauthn";
import { runFinMigration } from "./migrate_fin";
import { runSupportAiMigration } from "./migrate_support_ai";
import { runCashbackMigration } from "./migrate_cashback";
import { runTier2PendingMigration } from "./migrate_tier2_pending";
import { runQrMigration } from "./migrate_qr";
import { runBusinessKybMigration } from "./migrate_business_kyb";
import { runBillerBrandMigration } from "./migrate_biller_brands";
import { runBillCatalogueMigration } from "./migrate_bill_catalogue";
import { runVoucherMigration } from "./migrate_vouchers";
import { runAdminProfileMigration } from "./migrate_admin_profiles";
import { runStaffIdentityMigration } from "./migrate_staff_identity";
import { runVaultInterestZeroMigration } from "./migrate_vault_interest_zero";
import { runTransferEscalationMigration } from "./migrate_transfer_escalation";
import { runReconciliationUniquenessMigration } from "./migrate_reconciliation_uniqueness";
import { runBalanceAdjustmentMigration } from "./migrate_balance_adjustments";
import { runNameChangeProviderStepsMigration } from "./migrate_name_change_provider_steps";
import { runScheduledJobsMigration } from "./migrate_scheduled_jobs";
import { registerStaffRoutes } from "./staff/staffRoutes";
import { runCardMerchantMigration } from "./migrate_card_merchants";
import { verifyCardTransactionIdentityMigration } from "./cardTransactionIdentityMigration";
import { runFundingCardsMigration } from "./migrate_funding_cards";
import { runRecurringChargesMigration } from "./migrate_recurring_charges";
import { runSubscriptionDeliveryMigration } from "./migrate_subscription_delivery";
import { runBannerPlacementMigration } from "./migrate_banner_placement";
import { runAdminConsoleV2Migration } from "./migrate_admin_console_v2";
import { runSecurityRestrictionMigration } from "./migrate_security_restriction";
import { installStaffStepUp } from "./staff/stepUpWiring";
import { runBannerDestinationMigration } from "./migrate_banner_destination";
import { runSupportCsatMigration } from "./migrate_support_csat";
import { runSupportOwnershipMigration } from "./migrate_support_ownership";
import { runAdminNameRequestMigration } from "./migrate_admin_name_requests";
import { runVaultAutoFundMigration } from "./migrate_vault_autofund";
import { runScheduledTransfersMigration } from "./migrate_scheduled_transfers";
import { runCardUsdDocumentsMigration } from "./cards/usdDocuments";
import { runDueScheduledTransfers } from "./scheduledTransfers/runner";
import { notifyScheduledTransferOutcomes } from "./scheduledTransfers/notify";
import { runVaultPayoutMigration } from "./migrate_vault_payouts";
import { runVaultStaleBalanceMigration } from "./migrate_vault_stale_balances";

process.on("unhandledRejection", (reason: any) => {
  logger.error({ err: reason }, "[FATAL GUARD] Unhandled promise rejection — process kept alive");
});

process.on("uncaughtException", (err: Error) => {
  logger.error({ err }, "[FATAL GUARD] Uncaught exception — process kept alive");
});

const app: Express = express();
const httpServer = createServer(app);

// Trust the first proxy so rate limiters see the real client IP.
app.set("trust proxy", 1);

// Behind Cloudflare, `req.ip` above is a Cloudflare edge. This makes it the visitor. See clientAddress.ts.
app.use(cloudflareClientIp);

/*
 * CloudFront reaches the load balancer over HTTP, so `X-Forwarded-Proto` says http and
 * express-session withholds the Secure cookie. `CloudFront-Forwarded-Proto` is set by CloudFront
 * (clients cannot set it, and the load balancer only accepts CloudFront), so trust that instead.
 */
app.use((req, _res, next) => {
  if (String(req.headers["cloudfront-forwarded-proto"] ?? "").toLowerCase() === "https") {
    req.headers["x-forwarded-proto"] = "https";
  }
  next();
});

/* Do not advertise the framework to scanners. */
app.disable("x-powered-by");

const _hardcodedOrigins = new Set([
  "https://pulsepay.com.ng",
  "https://www.pulsepay.com.ng",
  // Admin console: `staff.` is current (Cloudflare Pages), `admin.` is the old Vercel host.
  // Credentialed callers are pinned in code; preview URLs go in CORS_ORIGINS.
  "https://staff.pulsepay.com.ng",
  "https://admin.pulsepay.com.ng",
]);

/**
 * Normalise a configured origin so it can match an `Origin` header (no path, no trailing slash).
 * A pasted `https://example.vercel.app/` otherwise never matches and shows as "Failed to fetch".
 */
function normaliseOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    // `new URL().origin` drops path, query and trailing slash and lowercases the host.
    return new URL(trimmed).origin;
  } catch {
    // Not a parseable URL; at least strip trailing slashes.
    return trimmed.replace(/\/+$/, "") || null;
  }
}

const _envOrigins = (process.env.CORS_ORIGINS ?? "")
  .split(",")
  .map(normaliseOrigin)
  .filter((o): o is string => !!o);
_envOrigins.forEach((o) => _hardcodedOrigins.add(o));

/**
 * CORS origin allowlist.
 *
 * Production cookies are `SameSite=None; Secure` and credentials are allowed, so any origin
 * accepted here can act as a logged-in user and read the responses. Exact matches only in
 * production; add deployment URLs to CORS_ORIGINS. Never allow `*.vercel.app`, as anyone can
 * deploy there.
 */
/**
 * Dev CORS patterns are opt-in (NODE_ENV=development or ALLOW_DEV_CORS=true), so an unset or
 * misspelled NODE_ENV fails closed.
 */
const _devCorsEnabled = isDevelopment || process.env.ALLOW_DEV_CORS === "true";

/**
 * Scoped suffix allowlist from CORS_ORIGIN_SUFFIXES (comma-separated), for Vercel previews.
 *
 * Vercel puts the team slug just before `.vercel.app`, so `-your-team.vercel.app` only matches
 * your own deployments. A suffix needs at least three labels with a non-empty leftmost one, so
 * `vercel.app` and `.vercel.app` are rejected.
 */
function isSpecificEnoughSuffix(suffix: string): boolean {
  if (!suffix.includes(".")) return false;
  const labels = suffix.split(".");
  // "vercel.app" -> 2 labels (too broad). ".vercel.app" -> leftmost is empty.
  return labels.length >= 3 && labels[0].length > 0;
}

const _rawSuffixes = (process.env.CORS_ORIGIN_SUFFIXES ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const _originSuffixes = _rawSuffixes.filter(isSpecificEnoughSuffix);
const _rejectedSuffixes = _rawSuffixes.filter((s) => !isSpecificEnoughSuffix(s));

function matchesAllowedSuffix(origin: string): boolean {
  if (_originSuffixes.length === 0) return false;
  // HTTPS only: a suffix rule must never authorise a plaintext origin.
  if (!origin.startsWith("https://")) return false;
  const host = origin.slice("https://".length).toLowerCase();
  // An Origin has no path; reject one so the suffix cannot be smuggled into a path segment.
  if (host.includes("/") || host.includes("@")) return false;
  return _originSuffixes.some((s) => host.endsWith(s));
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  // Explicit allowlist: the hardcoded production hosts plus anything in CORS_ORIGINS.
  if (_hardcodedOrigins.has(origin)) return true;
  // Deployment-preview suffixes, scoped to origins the operator owns.
  if (matchesAllowedSuffix(origin)) return true;
  // Local-development patterns, only when opted in.
  if (_devCorsEnabled) {
    if (/^https?:\/\/localhost(:\d+)?$/.test(origin)) return true;
    if (/^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)) return true;
    /*
     * No hosting-platform wildcards: anyone can register a subdomain there. Use
     * CORS_ORIGIN_SUFFIXES for previews. localhost and 127.0.0.1 cannot be registered by others.
     */
  }
  return false;
}

// Log the allowlist at boot: a CORS failure otherwise looks like the backend being down.
console.log(
  `[CORS] strict allowlist${_devCorsEnabled ? " + dev patterns (OPT-IN ACTIVE)" : ""} — ` +
  `allowed origins: ${Array.from(_hardcodedOrigins).join(", ")}` +
  (_devCorsEnabled ? " (+ localhost, 127.0.0.1)" : ""),
);
if (_devCorsEnabled) {
  console.warn(
    "[CORS] Dev CORS patterns are ACTIVE: localhost and 127.0.0.1 may make credentialed " +
    "requests. Prefer CORS_ORIGINS/CORS_ORIGIN_SUFFIXES on any deployment serving real users.",
  );
}
if (_originSuffixes.length > 0) {
  console.log(`[CORS] allowed origin suffixes: ${_originSuffixes.join(", ")}`);
}
for (const bad of _rejectedSuffixes) {
  console.error(
    `[CORS] IGNORING CORS_ORIGIN_SUFFIXES entry "${bad}" — too broad. A suffix must be ` +
    `more specific than a registrable domain (e.g. "-your-team.vercel.app", not ".vercel.app"), ` +
    "otherwise any stranger's deployment on that host would be allowed to make credentialed requests.",
  );
}
if (_envOrigins.length === 0 && _originSuffixes.length === 0) {
  console.warn(
    "[CORS] Neither CORS_ORIGINS nor CORS_ORIGIN_SUFFIXES is set. Any frontend hosted " +
    "off-domain (e.g. a Vercel admin portal) will be blocked, which surfaces in the " +
    "browser as \"Failed to fetch\". Add its exact origin to CORS_ORIGINS.",
  );
}
// Comparisons trim NODE_ENV, but startup validation and some tooling read the raw value.
if (nodeEnvHasWhitespace) {
  console.warn(
    `[env] NODE_ENV is ${JSON.stringify(RAW_NODE_ENV)} — it has surrounding whitespace. ` +
    `Treating it as ${JSON.stringify(NORMALISED_NODE_ENV)}. Fix the variable: the raw value is ` +
    "still read by startup validation, so leaving it will keep causing confusing behaviour.",
  );
}
/*
 * When NODE_ENV is unset on a hosted deployment, production is inferred from platform markers.
 * Log it so the inference is visible.
 */
console.log(adminHostBootMessage());
if (productionInferredFromPlatform) {
  console.warn(
    `[env] NODE_ENV is ${JSON.stringify(RAW_NODE_ENV || "(unset)")} but this is a hosted ` +
    "deployment, so production protections (Secure/SameSite=None cookies, HSTS, the strict " +
    "CSP) are ON. Set NODE_ENV=production anyway: some dependencies read process.env.NODE_ENV " +
    "directly and cannot be told this.",
  );
}

/*
 * ALLOW_TEST_MODE skips OTPs and credits wallets without payment, so it is refused in production.
 * Log loudly so an operator who set it knows the shortcuts are off.
 */
if (testModeRequestedButRefused) {
  console.error(
    "[env] ALLOW_TEST_MODE=true is set on a PRODUCTION deployment. Every test-mode " +
    "shortcut is being REFUSED (they fabricate identity and money, so they are " +
    "environment-gated as well as flag-gated). Remove ALLOW_TEST_MODE from this " +
    "environment: leaving it set is misleading and will mask a real misconfiguration.",
  );
}

/**
 * Redirect `www` to the apex so cookies, CORS and search engines see one host.
 *
 * 308 rather than 301, because a 301 lets clients turn a POST into a GET. Mounted before CORS,
 * sessions and rate limiters so a redirect costs no quota and sets no cookie.
 */
const CANONICAL_HOST = "pulsepay.com.ng";

app.use((req, res, next) => {
  /* With `trust proxy` set, `req.hostname` is the name the customer used. */
  const host = (req.hostname || "").toLowerCase();
  if (host === `www.${CANONICAL_HOST}`) {
    /* Keep path and query from `req.originalUrl` so deep links survive. */
    res.redirect(308, `https://${CANONICAL_HOST}${req.originalUrl}`);
    return;
  }
  next();
});

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin!);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS");
    // X-Staff-Token / X-Staff-Challenge: staff console credentials, since Safari/iOS drop the
    // third-party cookie. X-Admin-Token: kept so deprecated endpoints return 410, not a CORS error.
    // Idempotency-Key: required by balance adjustments. X-Staff-Step-Up: see staff/stepUp.ts.
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type,Authorization,Idempotency-Key,X-Requested-With,X-User-ID,X-Admin-Token,X-Staff-Token,X-Staff-Challenge,X-Staff-Step-Up",
    );
    res.setHeader("Vary", "Origin");
  }
  if (req.method === "OPTIONS") { res.status(204).end(); return; }
  next();
});

/*
 * CSRF: refuse state-changing /api/ requests from untrusted origins, using the CORS allowlist.
 * Mounted before body parsing and the session. See csrfOriginGuard.ts.
 */
app.use(csrfOriginGuard(isAllowedOrigin));

/*
 * Response compression, after CORS and before body parsing. Transaction JSON compresses by
 * 80-90%, which matters on slow mobile connections. Below 1 KB it is not worth the CPU. Only
 * text and JSON are compressed: statement PDFs are streamed and already compact. A handler can
 * opt out with `X-No-Compression`.
 */
/*
 * Request timing, first so it covers everything after it. Records the route pattern only, never
 * the populated URL, which can contain an account number or user id.
 */
app.use(requestTiming);

app.use(
  compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.headers["x-no-compression"]) return false;
      const type = String(res.getHeader("Content-Type") ?? "");
      // PDFs, images and octet-streams are already compressed or streamed.
      if (type && !/^(application\/json|application\/.*\+json|text\/)/i.test(type)) {
        return false;
      }
      return compression.filter(req, res);
    },
  }),
);

// rawBody capture for webhook signature verification
declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

/*
 * JSON body limits: small by default, large only on listed routes. Unauthenticated routes would
 * otherwise parse megabytes per request before any code runs. 512kb still fits the largest admin
 * JSON save.
 *
 * `/api/kyc/tier1` carries a base64 selfie (3 MB default, about 4 MB encoded); a test checks
 * LARGE_JSON_LIMIT stays above FACIAL_MAX_IMAGE_BYTES. The large parser must be mounted first:
 * body-parser skips a request that is already parsed.
 */
export const DEFAULT_JSON_LIMIT = "512kb";
export const LARGE_JSON_LIMIT = "6mb";
/** Routes that legitimately carry a large JSON body. Keep this list as short as possible. */
export const LARGE_JSON_ROUTES: readonly string[] = ["/api/kyc/tier1", "/api/cards/usd-documents", "/api/admin/content/images", "/api/security/recovery/verify-face"];

const captureRawBody = (req: any, _res: any, buf: Buffer) => {
  req.rawBody = buf;
};

  // Every refused request (401) is logged with its path and reason, so a customer being signed
// out can be traced. No body, token or personal data is written.
app.use((req: any, res: any, next: any) => {
  const json = res.json.bind(res);
  res.json = (body: any) => {
    if (res.statusCode === 401 && body && typeof body.code === "string") res.locals.authCode = body.code;
    return json(body);
  };
  res.on("finish", () => {
    if (res.statusCode !== 401) return;
    const uid = String(req.session?.userId ?? "").slice(0, 8) || "-";
    const auth = req.headers?.authorization ? "bearer" : req.headers?.cookie ? "cookie" : "none";
    console.warn(`[Auth401] ${req.method} ${String(req.originalUrl || req.url).split("?")[0]} user=${uid} via=${auth} code=${res.locals?.authCode ?? "-"}`);
  });
  next();
});
app.use(
  [...LARGE_JSON_ROUTES],
  express.json({ limit: LARGE_JSON_LIMIT, verify: captureRawBody }),
);

app.use(
  express.json({
    limit: DEFAULT_JSON_LIMIT,
    verify: captureRawBody,
  }),
);

/*
 * Capture rawBody for form-encoded deliveries too. The card issuer's and Resend's signatures are
 * over the exact bytes, and without this a form-encoded webhook has no rawBody to verify.
 */
app.use(
  express.urlencoded({
    extended: false,
    // Same cap as JSON; form-encoded deliveries here are small provider webhooks.
    limit: DEFAULT_JSON_LIMIT,
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

// Defensive HTTP headers
/*
 * Admin/customer isolation, before anything else reads the request. The cookie shim runs first so
 * the session sees the renamed cookie; the host guard then 404s admin paths on the customer host.
 */
app.use(legacySessionCookieShim);
/*
 * Mobile bearer tokens, translated into a session cookie. Must run before `getSession()`, which
 * `setupAuth` installs inside the boot IIFE below. See bearerSession.ts for why bearer requests
 * must still go through express-session.
 */
app.use(bearerSessionShim);
app.use(adminHostGuard);

app.use(securityHeaders);

/*
 * The healthcheck sits above the rate limiter, whose Postgres store would make every probe a
 * database write and let a cold database fail a deploy. Probes also should not share the
 * per-IP budget with real traffic.
 */
/**
 * Boot state, and the healthcheck that reads it.
 *
 * `index.ts` starts listening before the boot IIFE finishes, so routes do not exist while
 * migrations run. The healthcheck answers 503 until boot completes, so traffic is not routed to
 * a container that would 404; the load balancer grace period covers the wait.
 */
type BootState = "booting" | "ready" | "failed" | "draining";
let bootState: BootState = "booting";

/**
 * Shutdown has begun (SIGTERM), so `/api/health` answers 503 while in-flight requests finish.
 * One-way: a draining process never becomes ready again.
 */
export function beginDraining(): void {
  bootState = "draining";
}

function isDraining(): boolean {
  return bootState === "draining";
}
const PROCESS_STARTED_AT = new Date().toISOString();

/**
 * The canonical `/api/health`, registered before the boot IIFE so it answers during boot and
 * wins over any later handler.
 */
app.get("/api/health", (_req, res) => {
  const body = {
    status: bootState === "ready" ? "ok" : bootState,
    commit: process.env.GIT_COMMIT_SHA?.slice(0, 7) ?? "unknown",
    branch: process.env.GIT_BRANCH ?? "unknown",
    /* If this has not changed after a deploy, the deploy did not take effect. */
    startedAt: PROCESS_STARTED_AT,
    uptimeSeconds: Math.round(process.uptime()),
  };
  // 503 while booting or draining; 500 when boot failed, to tell a crash loop from a slow boot.
  if (bootState === "ready") return res.json(body);
  return res.status(bootState === "failed" ? 500 : 503).json(body);
});

/*
 * Provider webhooks get their own larger budget. `generalApiLimiter` also skips these paths
 * (`isInboundWebhookPath` in security.ts). A webhook must not get 429 from a shared NAT budget;
 * 9PSB stops after ten attempts.
 */
app.use("/api/webhooks/", webhookLimiter);

// General API rate limit; skips /api/webhooks/, which webhookLimiter covers.
app.use("/api/", generalApiLimiter);

// Boot: run migrations + register all routes + serve frontend in production
(async () => {
  // Provider-neutral column renames run before anything else touches the schema
  // (see migrate_provider_rename.ts); otherwise the ledger reads a missing column.
  try {
    await runProviderRenameMigrations();
  } catch (e) {
    logger.error({ err: e }, "Provider rename migration FAILED — ledger columns may be inconsistent");
  }
  /*
   * Label every virtual account with its provider before anything reads one. `drizzle-kit push`
   * would default real 9PSB accounts to 'legacy', and read paths only serve rows labelled 'psb'.
   */
  /*
   * The background-job schedule. Every job must claim a row here before running, so without this
   * table no background job runs at all.
   */
  try {
    await runScheduledJobsMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Scheduled-job table migration FAILED — NO background job can claim a run, so none of them " +
        "will execute: outbox delivery, Tier 2 reconciliation, the compliance sweep and vault " +
        "auto-funding are all stopped until this succeeds",
    );
  }

  try {
    await runVirtualAccountProviderMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Virtual-account provider migration FAILED — accounts may be unlabelled and will NOT be served",
    );
  }
  /*
   * The provider-tier mirror. Its drift report reads `provider`, so it runs after that is filled.
   * Non-fatal: the columns only copy what the provider reports.
   */
  try {
    await runProviderTierMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Provider-tier migration FAILED — our KYC tier cannot be reconciled against the bank's",
    );
  }
  /*
   * Enforce account-number uniqueness in the database: audit duplicates, retire the safe ones,
   * create and verify the indexes. Runs after the provider migration, as resolution depends on
   * `provider`. Non-fatal: a missing constraint raises a CRITICAL security event, and the
   * application guards hold money rather than misdirect it.
   */
  try {
    await runAccountUniquenessMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Account-uniqueness migration FAILED — the database may not be enforcing one account number per customer",
    );
  }
  /*
   * Suspense table for inbound credits that match no single customer. Must exist before the first
   * webhook: the write happens after the provider is acked, so a missing table loses the deposit.
   */
  try {
    await ensureCreditQuarantineTable();
  } catch (e) {
    logger.error(
      { err: e },
      "Credit-quarantine migration FAILED — unattributable inbound credits cannot be recorded",
    );
  }
  /*
   * Who an inbound credit came from, so a bank-rail credit from another PulsePay customer shows as
   * a PulsePay transfer. Failure costs labels only.
   */
  try {
    await ensureTransactionOriginsTable();
  } catch (e) {
    logger.error({ err: e }, "Transaction-origins migration FAILED — inbound credits will show without their sender");
  }
  try {
    await ensureSupportUploadsTable();
  } catch (e) {
    logger.error({ err: e }, "Support-uploads migration FAILED — customers cannot attach files to reports");
  }
  /*
   * Double-entry journal, in order: DDL (creates the posting trigger on `transactions`), then a
   * one-off backfill of rows written before the trigger (guarded by `applied_migrations`), then
   * verification. All non-fatal: the journal is a reporting mirror and money paths are guarded
   * separately.
   */
  try {
    await ensureDoubleEntryLedger();
  } catch (e) {
    logger.error({ err: e }, "Double-entry ledger migration FAILED — money movement will not be journalled");
  }
  try {
    const backfill = await runLedgerBackfill();
    if (!backfill.alreadyApplied) {
      logger.info(
        {
          transactionsSeen: backfill.transactionsSeen,
          transactionsPosted: backfill.transactionsPosted,
          walletsWithUnexplainedResidual: backfill.walletsWithResidual.length,
          unexplainedNgn: (backfill.openingResidualTotalMinor / 100).toFixed(2),
          unmappedEntries: backfill.unmappedEntries,
          unmappedTypes: backfill.unmappedTypes,
        },
        "Ledger backfill applied",
      );
    }
  } catch (e) {
    logger.error({ err: e }, "Ledger backfill FAILED — historical transactions are not journalled");
  }
  try {
    const verification = await verifyLiveLedger();
    const line = describeVerification(verification);
    if (verification.balanced) logger.info({ verification }, line);
    // A discrepancy is missing history or money moved without a record, so log it as an error.
    else logger.error({ verification }, line);
  } catch (e) {
    logger.error({ err: e }, "Ledger verification could not run");
  }
  /*
   * Indexes for hot read paths, built CONCURRENTLY so `transactions` is not locked. Non-fatal:
   * failures are logged per index and `verify:performance-indexes` exits non-zero.
   */
  try {
    await runPerformanceIndexMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Performance-index migration FAILED — hot queries may fall back to sequential scans",
    );
  }
  // Revenue margin columns and fee-engine tables. Deploys do not run `drizzle-kit push`,
  // so the transfer path needs these ensured here.
  try {
    await runRevenueMarginMigrations();
  } catch (e) {
    logger.error({ err: e }, "Revenue margin migration FAILED — transfer fee logging may be broken");
  }
  // Normalise transfer pricing to a flat ₦50 and repair tier gaps and below-cost token fees.
  // Runs once, so later admin changes stay. Needs the revenue-margin tables above.
  try {
    await runFlatPricingMigration();
  } catch (e) {
    logger.error({ err: e }, "Flat pricing migration FAILED — transfer fees may not match the intended ₦50");
  }
  /*
   * Move transfer pricing onto the five canonical brackets, after the flat-pricing repair so the
   * corrected prices are carried forward. Non-fatal: the previous bands still price correctly.
   */
  try {
    await runPricingBracketsMigration();
  } catch (e) {
    logger.error({ err: e }, "Pricing brackets migration FAILED — transfer pricing may still use the previous bands");
  }
  /*
   * FX snapshot columns on card_transactions and the FX settings rows. Non-fatal: without them
   * funding still converts correctly but the rate is not recorded, so reversals use the live rate.
   */
  try {
    await runCardFxMigrations();
  } catch (e) {
    logger.error({ err: e }, "Card FX migration FAILED — conversions will not record the rate they used");
  }
  /*
   * Swerv customer-sync and card-issuance tables. Fatal: without them requests would be accepted
   * that cannot settle safely.
   */
  await runSwervMigrations();
  /*
   * Card balance drift and funding reconciliation tables. Non-fatal: they hold findings about
   * money, not money, and the sweeps fall back to logging.
   */
  try {
    await runCardReconciliationMigrations();
    await runWalletDriftMigrations();
    // The journal's findings table; findings, not money.
    await runLedgerIncidentMigrations();
    /*
     * A customer balance cannot change without a matching journal entry. Installed in report mode,
     * so it alarms rather than refuses; see migrate_ledger_authority.ts.
     */
    await runLedgerAuthorityMigration();
    // Prepaid provider float tables. Kept for historical rows and for the next prepaid provider.
    await runVasPrepaidMigration();
    await runTransferReferenceMigration();
    /* Records which stuck transfers were already escalated, so a deploy does not re-alert them. */
    await runTransferEscalationMigration();
    /* One reconciliation report per business day, keyed by a timezone-independent `reporting_day`. */
    await runReconciliationUniquenessMigration();
    /*
     * Manual balance adjustment workflow. It records decisions; the money still moves through
     * `wallets`/`transactions` under the usual locking and journal rules.
     */
    await runBalanceAdjustmentMigration();
    // A Vault pays no interest; clear the old "7.00" rate from existing rows.
    await runVaultInterestZeroMigration();
    /*
     * Partner-side confirmations a name change waits on. Non-fatal: the review route refuses to
     * approve if it cannot read the table.
     */
    await runNameChangeProviderStepsMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Card reconciliation migration FAILED — balance drift detection and funding reconciliation will not record",
    );
  }
  /*
   * Staged onboarding columns, contact_verifications, and the backfill that marks existing
   * customers COMPLETE. Without the backfill they default to 'ACCOUNT' and are sent back through
   * registration; onboarding endpoints treat a missing column as "not migrated".
   */
  try {
    await runOnboardingMigrations();
  } catch (e) {
    logger.error({ err: e }, "Onboarding migration FAILED — existing users may be routed back into onboarding");
  }
  /*
   * CHECK constraints on money columns, so the database refuses negative or NaN amounts.
   * Non-fatal because routes validate too, but a failure should be chased.
   */
  try {
    await runWalletIntegrityMigration();
  } catch (e) {
    logger.error({ err: e }, "Wallet integrity constraints FAILED — money columns are unguarded at the database level");
  }
  /*
   * The table behind the Statement of Account QR code. Non-fatal: statements are issued with
   * "verification unavailable" instead of a QR.
   */
  try {
    await runStatementVerificationMigration();
  } catch (e) {
    logger.error({ err: e }, "Statement verification migration FAILED — statements will be issued without QR verification codes");
  }
  /*
   * Unified support cases: creates the ticket tables and copies in the four older support systems.
   * Non-fatal: new tickets still work and old rows are only read.
   */
  try {
    const result = await runSupportTicketMigration();
    const carried =
      result.migratedSupportMessages +
      result.migratedChatRooms +
      result.migratedGuestThreads +
      result.migratedDisputes;
    if (carried > 0) {
      logger.info({ ...result }, `Support consolidation: carried ${carried} legacy record(s) into support_tickets`);
    }
  } catch (e) {
    logger.error({ err: e }, "Support ticket migration FAILED — the support queue may be missing historical cases");
  }
  /*
   * Email channel on support cases; needs the support tables. Non-fatal: the inbound route
   * reports itself unconfigured.
   */
  try {
    const email = await runSupportEmailMigration();
    if (email.columnsAdded.length || email.attachmentsTableCreated) {
      logger.info({ ...email }, "Support email channel schema applied");
    }
  } catch (e) {
    logger.error(
      { err: e },
      "Support email migration FAILED — inbound email cannot be threaded onto cases",
    );
  }
  /*
   * Payment idempotency. Fatal: every money route claims a key first and `idempotent()` answers
   * 503 when it cannot, so a missing table would stop all payments with no obvious cause.
   */
  try {
    const idem = await runIdempotencyMigration();
    if (idem.created) logger.info("Created idempotency_keys — payment idempotency is now enforced");
  } catch (e) {
    logger.error({ err: e }, "Idempotency migration FAILED — refusing to serve, as money routes cannot be protected");
    throw e;
  }
  try {
    await runMigrations();
  } catch (e) {
    logger.error({ err: e }, "Required security/KYC migrations failed — refusing to serve an unsafe partial schema");
    throw e;
  }
  try {
    // Fraud tables, missing compliance tables, and the append-only audit log triggers.
    // Fatal: a regulated wallet cannot serve without fraud monitoring and an immutable audit trail.
    const fraud = await runFraudMigration();
    // Staff-raised suspicious-activity flags and their append-only review timeline.
    await runActivityFlagsMigration();
    /*
     * Admin staff records. Must run after the fraud migration: it briefly lifts the
     * `admin_audit_logs` UPDATE/DELETE trigger to stamp staff IDs onto old rows.
     */
    await runAdminProfileMigration();
    if (fraud.createdTables.length) {
      logger.info({ tables: fraud.createdTables }, "Created fraud monitoring tables");
    }
  } catch (e) {
    logger.error({ err: e }, "Fraud/audit migration FAILED — refusing to serve without transaction monitoring or an append-only audit trail");
    throw e;
  }
  try {
    /*
     * Staff identity tables and, once, the first super-admin. Fatal: without them no administrator
     * can sign in.
     */
    await runStaffIdentityMigration();
  } catch (e) {
    logger.error({ err: e }, "Staff identity migration FAILED — refusing to serve without the staff authentication tables");
    throw e;
  }
  try {
    // Encrypts remaining plaintext PANs and deletes stored CVVs (PCI). Fatal.
    await runCardPciMigration();
  } catch (e) {
    logger.error({ err: e }, "Card PCI migration failed — refusing to serve with unprotected card credentials at rest");
    throw e;
  }
  try {
    /*
     * Moves users.date_of_birth into users.date_of_birth_encrypted. Runs after the card PCI
     * migration, which already fails on a bad KYC_ENCRYPTION_KEY. Non-fatal:
     * `readDateOfBirth()` falls back to the plaintext column.
     */
    await runDobEncryptionMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Date-of-birth encryption migration FAILED — dates of birth remain in plaintext at rest. " +
        "Reads fall back to the plaintext column so customers are unaffected; chase this.",
    );
  }
  try {
    // The partial unique index created here is what stops the subscription biller charging twice.
    await runSubscriptionDunningMigration();
    /*
     * Delivery targets. The biller writes `delivery_status` in the same transaction as the debit,
     * so without it every renewal rolls back.
     */
    await runSubscriptionDeliveryMigration();
    /*
     * Premium VIP limit grants. `assertSpendWithinLimits` selects `premium_vip_daily_ngn` inside
     * the debit transaction, so a missing column would fail every transfer.
     */
    await runLimitUpgradeMigration();
  } catch (e) {
    logger.error({ err: e }, "Subscription dunning migration FAILED — refusing to serve a recurring biller without its idempotency index");
    throw e;
  }
  try {
    // Lockout, restriction, cool-off, device and facial-verification columns, all read by
    // controls that decide whether money may leave an account.
    await runAccountSecurityMigration();
  } catch (e) {
    logger.error({ err: e }, "Account security migration FAILED — refusing to serve without the lockout and restriction columns");
    throw e;
  }
  try {
    // Identity Vault and facial enrollment. Non-fatal: no money or login control reads these
    // tables and onboarding writes to them best-effort.
    await runIdentityVaultMigration();
  } catch (e) {
    logger.error({ err: e }, "Identity vault migration FAILED — identity vault and facial enrollment unavailable");
  }
  try {
    /*
     * Referral cash-reward columns and controls. Non-fatal, but logged as an error:
     * `checkAndProcessMilestone` swallows its own errors, so referrals would sit at `pending`
     * with no other sign.
     */
    await runReferralCashMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Referral cash migration FAILED — referral rewards will not be recorded or paid",
    );
  }
  try {
    /*
     * Biometric quick sign-in columns. Non-fatal: customers fall back to their password.
     */
    await runBiometricLoginMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Biometric quick sign-in migration FAILED — biometric login will not be available",
    );
  }
  try {
    /*
     * Biometric authorisation of the transaction PIN, kept apart from quick sign-in so a login
     * credential never authorises a payment. Non-fatal: `checkPinForDebit` needs a positive grant,
     * so missing columns mean the PIN is required.
     */
    await runTxnBiometricMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Biometric transaction-PIN migration FAILED — biometric payment authorisation " +
        "will be unavailable and every money-out action will require the 4-digit PIN",
    );
  }
  try {
    /*
     * HMAC request-signing columns (see requestSigning.ts). Non-fatal: with no secrets enrolled,
     * `requireSignedRequestIfEnrolled` lets requests through.
     */
    await runRequestSigningMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Request-signing migration FAILED — HMAC request signing will be unavailable; " +
        "money-moving endpoints remain protected by the transaction PIN, session " +
        "authentication and idempotency as before",
    );
  }
  try {
    /*
     * `refresh_tokens` for mobile bearer auth (see migrate_refresh_tokens.ts). Non-fatal:
     * `POST /api/auth/token` answers 503 `BEARER_UNAVAILABLE` and the app uses its session cookie.
     * Every mint writes a row, so no unrecorded token can be issued.
     */
    await runRefreshTokensMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Refresh-token migration FAILED — mobile bearer authentication will be " +
        "unavailable and the app will continue to authenticate with the session cookie",
    );
  }
  try {
    /*
     * `active_sessions.device_model` (see migrate_device_model.ts). Non-fatal, but login handlers
     * swallow insert errors, so without it session records silently stop.
     */
    await runDeviceModelMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Device-model migration FAILED — active session records may not be written, so " +
        "'Where you're signed in' will be incomplete",
    );
  }
  try {
    /*
     * Remove cable/electricity entries from `biller_instant_discounts` (see
     * migrate_purge_utility_discounts.ts). Non-fatal: nothing reads those keys.
     */
    await runPurgeUtilityDiscountsMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Utility discount purge FAILED — stale cable/electricity discount values remain in " +
        "biller_instant_discounts. They are inert, but they will still show in the admin editor",
    );
  }
  try {
    /*
     * Turn the flat utility fee into the per-biller map (see migrate_per_biller_fees.ts).
     * Non-fatal: with no entry, `feeForBiller` charges no convenience fee.
     */
    await runPerBillerFeesMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Per-biller fee migration FAILED — vas_convenience_fees may be empty, so no utility " +
        "convenience fee will be charged until it is set in the admin panel",
    );
  }
  try {
    /*
     * WebAuthn/passkey columns (see webauthn.ts). Non-fatal: web step-up falls back to the PIN.
     */
    await runWebauthnMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "WebAuthn migration FAILED — passkey step-up will be unavailable on web; " +
        "the transaction PIN remains the money-out gate as before",
    );
  }
  try {
    /*
     * push_devices, push_outbox and push_receipts, and drop the old Web Push push_subscriptions.
     * Non-fatal: push does not guard money.
     */
    await runPushDevicesMigration();
  } catch (e) {
    logger.error({ err: e }, "Push devices migration failed — notifications will not be delivered, continuing to serve");
  }

  try {
    /*
     * users.pnd_* and compliance_sync_logs (Post No Debit). Non-fatal although it guards money:
     * readers of `pnd_restricted_at` fail closed (`enforceKycLimits` answers 503,
     * `assertSpendWithinLimits` rolls back), so outbound money stops while inbound keeps working.
     */
    await runPndMigration();
  } catch (e) {
    logger.error({ err: e }, "PND migration failed — outbound money movement will fail closed until this is fixed, continuing to serve");
  }

  try {
    /*
     * Rich notification columns (category, icon, CTA, banner, broadcast_id). Non-fatal:
     * `notifyUser` catches its own failures. All nullable; clients derive a category from `type`.
     */
    await runBroadcastMigration();
  } catch (e) {
    logger.error({ err: e }, "Broadcast column migration failed — in-app notifications will not be written, continuing to serve");
  }

  try {
    /*
     * email_broadcasts and users.broadcast_opt_out_at. Non-fatal: the audience query reads the
     * opt-out column directly, so a missing column makes sends fail rather than mail opted-out users.
     */
    await runEmailBroadcastMigration();
  } catch (e) {
    logger.error({ err: e }, "Email broadcast migration failed — admin broadcasts unavailable, continuing to serve");
  }

  try {
    /*
     * Email module tables. Non-fatal: `resolveEmailAudience` reads `email_preferences` and
     * `email_suppressions` directly, so a missing table makes campaigns fail rather than mail
     * opted-out or bounced addresses. A CHECK constraint that existing data violates stops the
     * migration with an error.
     */
    await runEmailModuleMigration();
  } catch (e) {
    logger.error({ err: e }, "Email module migration failed — admin Email screens unavailable, continuing to serve");
  }

  try {
    /*
     * high_value_flags, the compliance monitoring queue. Non-fatal: it is monitoring, not a
     * control, and `assessHighValue` swallows its own failures.
     */
    await runHighValueMigration();
  } catch (e) {
    logger.error({ err: e }, "High-value flag migration failed — risk monitoring will not record, continuing to serve");
  }

  try {
    /*
     * email_outbox, the durable transactional email queue. Non-fatal: `queueEmail` logs and returns
     * an error without throwing, so notifications become log lines.
     */
    await runEmailOutboxMigration();
  } catch (e) {
    logger.error({ err: e }, "Email outbox migration failed — transactional email will not be queued, continuing to serve");
  }

  try {
    /*
     * transactions.bill_provider, which provider vended a bill. Non-fatal and fails closed: the
     * fallback provider's write-ahead claim throws before any HTTP call, so the fallback does not vend.
     */
    await runBillProviderMigration();
    /* Reconciliation state. Non-fatal: without it the reconciler loses bookkeeping, not money. */
    await runReconciliationMigration();
    /*
     * Electricity token column. Non-fatal: without it the meterToken webhook does not ack and 9PSB
     * retries, so the token is delayed, not lost.
     */
    await runMeterTokenMigration();
  } catch (e) {
    logger.error({ err: e }, "bill_provider migration failed — the bills fallback will not vend, continuing to serve");
  }

  try {
    /*
     * support_kb_entries and support_handoffs for the support assistant. Non-fatal: no money path
     * reads them, and the assistant falls back to its built-in knowledge.
     */
    await runSupportAiMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Support AI migration failed — the assistant will fall back to built-in knowledge and handoffs cannot be recorded, continuing to serve",
    );
  }
  // Its own step: airtime and data still sell (without cashback) if this ever fails.
  try {
    await runCashbackMigration();
  } catch (e: any) {
    console.error("[Migration] Cashback tables FAILED — purchases continue without cashback:", e?.message);
  }

  try {
    /*
     * users.identity_pending_since, the Tier 2 pending clock. Non-fatal, but logged as an error:
     * the reconciler falls back to `updated_at`, which any unrelated update resets, deferring the
     * poll and the stuck-upgrade alert.
     */
    await runTier2PendingMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Tier 2 pending-clock migration failed — the reconciler will fall back to updated_at, which can defer both polling and the stuck-upgrade alert",
    );
  }

  try {
    /*
     * qr_merchants and qr_codes. Non-fatal: only the QR feature reads them. 9PSB has no API to
     * read a merchant back, so the route refuses to register at 9PSB while the table is missing.
     */
    await runQrMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "QR migration failed — QR merchant registration and code issuance will refuse rather than risk creating a merchant at 9PSB that we cannot record",
    );
  }

  try {
    /*
     * business_verifications: the five fields 9PSB requires for corporate onboarding. Non-fatal;
     * without them every KYB submission fails with a database error.
     */
    await runBusinessKybMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Business KYB migration failed — business verification submissions will fail until the business_email/business_phone/industrial_sector/contact_person columns exist",
    );
  }

  try {
    /*
     * biller_brands, the telco/DISCO/cable catalogue and logo URLs. A warning only: both clients
     * fall back to a compiled-in copy.
     */
    await runBillerBrandMigration();
  } catch (e) {
    logger.warn(
      { err: e },
      "Biller brand migration failed — apps will fall back to their built-in brand tiles and remote logos will not appear",
    );
  }

  try {
    /*
     * bill_catalogue_*, the PulsePay bill storefront and provider mappings. Non-fatal: with nothing
     * configured the provider catalogue passes through. Logged as an error because operators lose
     * the admin catalogue controls.
     */
    await runBillCatalogueMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Bill catalogue migration failed — the admin catalogue will be unavailable and the storefront " +
        "will fall back to the raw provider catalogue for every biller",
    );
  }

  try {
    /*
     * Gift-card voucher table. Non-fatal (see migrate_vouchers.ts): vouchers sit behind
     * `vouchers_enabled`. The purchase path must confirm the table exists before debiting, or a
     * bought code would have nowhere to be stored.
     */
    await runVoucherMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Voucher migration failed — gift cards cannot be sold on this deployment. The purchase path " +
        "refuses before debiting when the table is absent, so no customer can be charged for a " +
        "voucher that cannot be stored, but nothing will work until this is fixed",
    );
  }

  try {
    /*
     * Provider transaction identity on card funding rows. Startup only verifies; deployment builds
     * the unique index CONCURRENTLY. Fatal, as card funding is unsafe without it.
     */
    await verifyCardTransactionIdentityMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Card transaction identity verification FAILED — run the deployment migration before serving card funding",
    );
    throw e;
  }

  try {
    /*
     * Card merchant columns, written by `handleCardTransaction` on every card purchase. Without
     * them card spend silently stops being recorded, so this logs an error.
     */
    await runCardMerchantMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Card merchant migration FAILED — card transactions cannot be recorded until this is fixed",
    );
  }

  try {
    /*
     * Saved funding cards. A warning only: Flutterwave's hosted link does not read this table,
     * so only one-tap funding is lost.
     */
    await runFundingCardsMigration();
  } catch (e) {
    logger.warn(
      { err: e },
      "Funding cards migration failed — one-tap card funding unavailable, continuing to serve",
    );
  }

  try {
    /*
     * Recurring-charge columns, also written by `handleCardTransaction` on every card purchase,
     * so a failure is an error.
     */
    await runRecurringChargesMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Recurring charge migration FAILED — card transactions cannot be recorded until this is fixed",
    );
  }

  try {
    /*
     * app_banners.placement. Non-fatal: the public route falls back to every active banner.
     */
    await runBannerPlacementMigration();
  } catch (e) {
    logger.warn(
      { err: e },
      "Banner placement migration failed — banners will not be filtered by surface",
    );
  }

  try {
    // Staff name and ID on audit lines, manual risk ratings, admin locks, "The Latest" content.
    await runAdminConsoleV2Migration();
  } catch (e) {
    logger.warn(
      { err: e },
      "Admin console migration failed — audit lines will lack staff names until it succeeds",
    );
  }

  try {
    // Duress PIN and Emergency Lock (src/security/): the restriction columns, incidents, recovery.
    await runSecurityRestrictionMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Security restriction migration failed — money-out checks read users.security_restriction and will refuse until it succeeds",
    );
  }

  try {
    /*
     * `cta_type` / `cta_destination`, so a banner can open an app screen. Non-fatal: banners fall
     * back to the external `cta_url`.
     */
    await runBannerDestinationMigration();
    await runSupportCsatMigration();
    await runSupportOwnershipMigration();
    // A failed repair must not stop the migrations after it; it runs again on the next start.
    await import("./cards/kycSync.js")
      .then((m) => m.requeueRejectedBasicKyc())
      .catch((e) => logger.warn({ err: e?.message }, "[CardKycSync] registration repair skipped"));
    await runAdminNameRequestMigration();
  } catch (e) {
    logger.warn(
      { err: e },
      "Banner destination migration failed — banners can still link externally but not to app screens",
    );
  }

  try {
    /*
     * vault_payouts, vault withdrawals in flight. A withdrawal writes a `pending` row and is
     * credited thirty minutes later, giving the customer time to cancel. See migrate_vault_payouts.ts
     * on `gross_amount`. Non-fatal: the insert shares the claim's transaction, so a missing table
     * rolls the withdrawal back. Logged as an error because withdrawals are broken until fixed.
     */
    await runVaultPayoutMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Vault payout migration FAILED — vault withdrawals will be refused until this is fixed (no money is at risk; the claim rolls back)",
    );
  }

  try {
    /*
     * Zero withdrawn vaults that still report their old balance. Needs `vault_payouts` to skip
     * vaults with a payout in flight. Idempotent; if it keeps finding rows, the write path has
     * regressed.
     */
    await runVaultStaleBalanceMigration();
  } catch (e) {
    logger.warn(
      { err: e },
      "Vault stale-balance backfill failed — a withdrawn vault may still display a balance it does not hold",
    );
  }

  try {
    /*
     * Recurring wallet-to-vault funding: schedules, occurrences, and the unique indexes that make
     * each occurrence run once. Non-fatal: without the tables the worker's claim throws and no money
     * moves. The migration throws if a unique index is missing; the occurrence insert shares the
     * debit's transaction, but an operator needs to see it.
     */
    await runVaultAutoFundMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Vault auto-fund migration FAILED — automatic vault funding will not run until this is fixed (no money is at risk; the worker's claim throws and rolls back)",
    );
  }

  try {
    // Scheduled transfers. If this fails the runner's queries fail and roll back; no money moves.
    await runScheduledTransfersMigration();
  } catch (e) {
    logger.error({ err: e }, "Scheduled transfers migration FAILED — scheduled payments will not run until this is fixed (no money is at risk)");
  }

  try {
    // USD card ID and passport photos. Without it, USD cards stay unavailable; naira cards are unaffected.
    await runCardUsdDocumentsMigration();
  } catch (e) {
    logger.error({ err: e }, "card_usd_documents migration FAILED — USD card verification uploads will fail until this is fixed");
  }

  try {
    /*
     * fin_budgets, fin_goals, fin_memory and fin_alerts_sent (not in the Drizzle schema).
     * Non-fatal: `fin/schema.ts` still creates them lazily. Runs before the Fin watch cron is
     * scheduled, since that cron uses the lazy path.
     */
    await runFinMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Fin planning migration failed — budgets/goals/memory will fall back to lazy creation on first use, continuing to serve",
    );
  }

  /*
   * Step-up confirmation (Staff ID + passkey or emailed code) in front of every sensitive staff
   * console mutation. Must be mounted before the routes it guards. See staff/stepUp.ts.
   */
  installStaffStepUp(app);

  await registerRoutes(httpServer, app);

  /*
   * Staff console API under /api/staff. Shares no auth with customer routes: own credentials, own
   * session cookie scoped to /api/staff, and staff-account roles.
   */
  registerStaffRoutes(app);

  /*
   * Push delivery in two passes, because Expo answers asynchronously. `drainOutbox` sends;
   * `pollReceipts` finds dead tokens, as DeviceNotRegistered arrives in a later receipt. Expo asks
   * for at least 15 minutes before a receipt is queried, so receipts are polled every 30.
   */
  scheduleJob({ name: "support-notification-intents", intervalMs: 60_000, bootDelayMs: 2_000, jitterMs: 5_000 }, async () => {
    await drainSupportNotificationIntents();
  });
  scheduleJob({ name: "push-outbox-drain", intervalMs: 60_000, bootDelayMs: 5_000, jitterMs: 5_000 }, async () => {
    await drainOutbox();
  });
  /*
   * Facial sessions whose provider callback never arrived are decided here, by the same
   * server-side status query a client poll uses; abandoned ones expire. Retention purge daily.
   */
  scheduleJob({ name: "facial-session-reconcile", intervalMs: 2 * 60_000, bootDelayMs: 30_000, jitterMs: 10_000 }, async () => {
    await reconcileFacialSessions();
  });
  // Tier 1 has no webhook: replay any 9PSB BVN SUCCESS whose vault write was lost.
  scheduleJob({ name: "identity-vault-bvn-sweep", intervalMs: 10 * 60_000, bootDelayMs: 45_000, jitterMs: 20_000 }, async () => {
    await sweepMissingBvnConfirmations();
  });
  scheduleJob({ name: "identity-retention-purge", intervalMs: 24 * 60 * 60_000, bootDelayMs: 60_000, jitterMs: 60_000 }, async () => {
    await purgeExpiredIdentityData();
  });
  /*
   * Attempts on boot; the persisted schedule decides whether it is due, so frequent deploys cannot
   * defer or repeat it.
   */
  scheduleJob(
    { name: "push-receipt-poll", intervalMs: 30 * 60_000, bootDelayMs: 20_000, jitterMs: 40_000, timeoutMs: 2 * 60_000 },
    async () => {
      await pollReceipts();
      await pruneSentOutbox();
    },
  );

  /*
   * Deliver queued email every 30 seconds, since these are transaction alerts; each pass is capped
   * at 100 rows. Pruning of month-old rows runs hourly.
   */
  scheduleJob({ name: "email-outbox-drain", intervalMs: 30_000, bootDelayMs: 5_000, jitterMs: 5_000 }, async () => {
    await drainEmailOutbox();
  });
  scheduleJob(
    { name: "email-outbox-prune", intervalMs: 60 * 60_000, bootDelayMs: 30_000, jitterMs: 60_000 },
    async () => {
      await pruneSentEmailOutbox();
    },
  );

  /*
   * Push queued account restrictions to their providers. The local restriction is already in force;
   * this only tells the provider and compliance queue. Runs on boot so a deploy cannot skip a row.
   */
  scheduleJob(
    { name: "restriction-sync", intervalMs: 2 * 60_000, bootDelayMs: 10_000, jitterMs: 10_000, critical: true },
    async () => {
      await drainRestrictionSync();
    },
  );

  /*
   * Re-measure cumulative spend against current thresholds. `storage.debitWallet` catches a
   * threshold crossed by spending; this catches compliance lowering a threshold. Hourly, against
   * 24-hour and 30-day windows. Attempts on boot after a delay and runs only if overdue, so
   * frequent deploys cannot skip it.
   */
  scheduleJob(
    {
      name: "high-value-sweep",
      intervalMs: 60 * 60_000,
      bootDelayMs: 30_000,
      jitterMs: 60_000,
      timeoutMs: 5 * 60_000,
      critical: true,
    },
    async () => {
      await sweepHighValue();
    },
  );

  /*
   * Ask 9PSB about Tier 2 upgrades whose `account_upgrade` webhook never arrived; otherwise the
   * customer stays PENDING with no exit. Hourly, since 9PSB approval takes 24 to 48 hours and each
   * call is billable and shares the rate limit. Attempts on boot, with the persisted due-check
   * preventing a burst. Ten-minute timeout: up to 25 sequential `upgrade_status` calls, each slow.
   */
  scheduleJob(
    {
      name: "kyc-upgrade-reconcile",
      intervalMs: 60 * 60_000,
      bootDelayMs: 45_000,
      jitterMs: 90_000,
      timeoutMs: 10 * 60_000,
      critical: true,
    },
    async () => {
      const outcome = await reconcilePendingUpgrades();
      /* All five counts, so "resolved 0" can be told apart: still pending, provider errors, or stale. */
      return {
        records: outcome.examined,
        note:
          `examined=${outcome.examined} resolved=${outcome.resolved} pending=${outcome.stillPending} ` +
          `errors=${outcome.errors} stale=${outcome.stale}`,
      };
    },
  );

  /*
   * Deliver approved KYC tiers to Swerv every five seconds. An empty pass is one indexed query;
   * failed rows keep their persisted 1/5/15/60/240-minute backoff. The `scheduleJob` lease stops
   * instances draining this non-idempotent queue concurrently, and five rows fit inside the
   * 12-minute timeout even if every Swerv call times out. Do not drain from an HTTP handler.
   */
  scheduleJob(
    {
      name: "card-kyc-sync",
      intervalMs: 5_000,
      bootDelayMs: 2_000,
      jitterMs: 1_000,
      timeoutMs: 12 * 60_000,
      critical: true,
    },
    async () => {
      const { drainCardKycSync } = await import("./cards/kycSync");
      await drainCardKycSync();
    },
  );

  scheduleJob(
    {
      name: "card-kyc-collision-reconcile",
      // The lookup is business-scoped and read-only, so it runs less often than the normal due
      // queue and processes at most five explicit collision rows per pass.
      intervalMs: 60_000,
      bootDelayMs: 5_000,
      jitterMs: 2_000,
      timeoutMs: 60_000,
      critical: false,
    },
    async () => {
      const { drainProviderCustomerCollisionReconciliations } = await import("./cards/kycSync");
      const outcome = await drainProviderCustomerCollisionReconciliations();
      return { records: outcome.considered, note: `adopted=${outcome.adopted}` };
    },
  );

  scheduleJob(
    {
      name: "card-issuance",
      intervalMs: 5_000,
      bootDelayMs: 3_000,
      jitterMs: 1_000,
      timeoutMs: 12 * 60_000,
      critical: true,
    },
    async () => {
      const { drainCardIssuanceAttempts } = await import("./cards/issuance.js");
      const outcome = await drainCardIssuanceAttempts();
      return { records: outcome.considered, note: `succeeded=${outcome.succeeded} awaiting=${outcome.awaiting} refunded=${outcome.refunded} unknown=${outcome.unknown}` };
    },
  );

  /*
   * Apply name changes whose hour has elapsed, every two minutes and on boot. The query is a
   * partial index scan. A sweep, not a `setTimeout`, so changes survive deploys; see
   * nameChangePromoter.ts.
   */
  scheduleJob(
    {
      name: "name-change-promote",
      intervalMs: 2 * 60_000,
      bootDelayMs: 15_000,
      jitterMs: 15_000,
      critical: true,
    },
    async () => {
    const { promoteDueNameChanges } = await import("./nameChangePromoter");
    const { notifyUser } = await import("./notifications/notifyUser");
    const cardKyc = await import("./cards/kycSync");
    const { VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE } = await import("./profileChangeRequests");
    const outcome = await promoteDueNameChanges({
      notify: async ({ userId, firstName, lastName }) => {
        await notifyUser({
          userId,
          /*
           * Wording lives in profileChangeRequests.ts beside the failure message. Sent only after
           * the name is live, not at approval.
           */
          title: VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE,
          body: `Your account now shows ${firstName} ${lastName}.`,
          type: "success",
          channelId: "security",
          // Keyed on the name so a later change to a different name is still announced.
          dedupeKey: `name-change-live-${firstName}-${lastName}`.toLowerCase(),
        });
      },
      resync: async ({ userId, tier }) => {
        // Only once the row holds the new name; see the promoter's docblock.
        await cardKyc.enqueueCardKycSync({ userId, tier, reason: "profile_name_change_applied" });
      },
      onCorrupt: ({ userId }) => {
        console.error(
          `[name-change-promote] user ${userId} had an effective time with no name; schedule cleared`,
        );
      },
      /*
       * A surface still showing the old name. The card is always reported: the issuer has no rename
       * API for `virtual_cards.name_on_card`, only a reissue.
       */
      onStaleSurface: ({ userId, surface }) => {
        console.warn(
          `[name-change-promote] user ${userId}: ${surface} still holds the previous name ` +
            `(no provider rename exists for it; a reissue is required)`,
        );
      },
    });
    if (outcome.promoted || outcome.cleared) {
      console.log(
        `[name-change-promote] applied=${outcome.promoted} cleared=${outcome.cleared}`,
      );
    }
    return { records: outcome.promoted, note: `cleared=${outcome.cleared}` };
    },
  );

  /*
   * Fin's proactive alerts, hourly. `fin/alertPolicy.ts` caps volume (one per sweep, three per
   * week, 20 hours apart, none 21:00 to 08:00 Lagos time); hourly just lets quiet hours defer
   * rather than drop an alert. Not run on boot, so a deploy does not send a burst.
   */
  scheduleJob(
    {
      name: "fin-watch",
      intervalMs: 60 * 60_000,
      bootDelayMs: 60_000,
      jitterMs: 120_000,
      timeoutMs: 5 * 60_000,
    },
    async () => {
    const outcome = await runFinWatch();
    /* Always log suppression reasons, to tell "nothing found" from "capped". */
    console.log(
      `[Fin watch] considered ${outcome.considered}, sent ${outcome.sent}` +
        `${Object.keys(outcome.suppressed).length ? `, suppressed ${JSON.stringify(outcome.suppressed)}` : ""}`,
    );
    return { records: outcome.sent, note: `considered=${outcome.considered}` };
    },
  );

  /**
   * Money Manager: recognise salaries, split them where the customer authorised it, mark tracked
   * bills paid, and send bill reminders, budget alerts and the Monday summary. Every step is
   * idempotent (see moneyManager/sweep.ts), so overlapping or repeated runs are harmless.
   */
  scheduleJob(
    {
      name: "money-manager",
      intervalMs: 10 * 60_000,
      bootDelayMs: 90_000,
      jitterMs: 60_000,
      timeoutMs: 8 * 60_000,
    },
    async () => {
      const o = await runMoneyManagerSweep();
      console.log(
        `[MoneyManager] ${o.enabled ? "" : "disabled; "}salaries detected ${o.salariesDetected}, processed ${o.salariesProcessed}, ` +
          `bills paid ${o.billsPaid}, reminders ${o.reminders}, budget alerts ${o.budgetAlerts}, summaries ${o.summaries}`,
      );
      return { records: o.salariesProcessed + o.reminders + o.budgetAlerts + o.summaries };
    },
  );

  /**
   * The pre-debit sweep: warn a customer whose wallet is short before a recurring charge.
   *
   * Moves no money. `last_warned_cycle_key` is claimed before sending, so each charge is warned once
   * however often this runs; hourly keeps "24 hours before" accurate. Runs on boot, unlike
   * fin-watch, because the customer still has time to act.
   */
  scheduleJob(
    {
      name: "subscription-pre-debit",
      intervalMs: 60 * 60_000,
      bootDelayMs: 45_000,
      jitterMs: 60_000,
      timeoutMs: 5 * 60_000,
      critical: true,
    },
    async () => {
    const outcome = await runPreDebitSweep();
    /* Log all counts so a sweep that sent nothing can be explained. */
    console.log(
      `[Subscriptions] pre-debit: scanned ${outcome.scanned}, warned ${outcome.warned}, ` +
        `funded ${outcome.funded}, already warned ${outcome.alreadyWarned}, failed ${outcome.failed}`,
    );
    return {
      records: outcome.scanned,
      note: `warned=${outcome.warned} funded=${outcome.funded} failed=${outcome.failed}`,
    };
    },
  );

  /*
   * Vault auto-funding every five minutes, the precision of the customer's chosen time; the query
   * uses a partial index on active schedules. Safe on boot and across replicas: each occurrence is
   * keyed by its scheduled instant and inserted with the debit under a unique constraint, and
   * `runOneOccurrence` locks the schedule `FOR UPDATE SKIP LOCKED`. Notifications are sent here
   * because `notifyUser` must not run inside a money transaction.
   */
  /*
   * Scheduled transfers. Moves money, so it is critical and runs on one instance at a time (the job
   * lease), with each payment also guarded by its own run row (scheduledTransfers/runner.ts).
   */
  scheduleJob(
    { name: "scheduled-transfers", intervalMs: 5 * 60_000, bootDelayMs: 45_000, jitterMs: 30_000, timeoutMs: 4 * 60_000, critical: true },
    async () => {
      const outcomes = await runDueScheduledTransfers(new Date(), 50, { notifyAdminsTransferNeedsRefund });
      if (outcomes.length) await notifyScheduledTransferOutcomes(outcomes);
      return outcomes.length;
    },
  );

  scheduleJob(
    {
      name: "vault-auto-fund",
      intervalMs: 5 * 60_000,
      bootDelayMs: 30_000,
      jitterMs: 30_000,
      timeoutMs: 4 * 60_000,
      critical: true,
    },
    async () => {
    const outcomes = await runDueAutoFunding();
    if (outcomes.length === 0) return;

    await notifyAutoFundOutcomes(outcomes);

    /* Count by outcome so funded, short and skipped can be told apart in the logs. */
    const funded = outcomes.filter((o) => o.status === "funded").length;
    const short = outcomes.filter((o) => o.status === "insufficient_funds").length;
    const skipped = outcomes.filter((o) => o.status === "skipped").length;
    console.log(
      `[VaultAutoFund] funded ${funded}, insufficient ${short}, skipped ${skipped}`,
    );
    return {
      records: outcomes.length,
      note: `funded=${funded} insufficient=${short} skipped=${skipped}`,
    };
    },
  );

  // Deep-link association documents for https://pulsepay.com.ng/app. Must stay above
  // serveStatic, whose catch-all would answer them with index.html.
  registerWellKnownRoutes(app);

  /* Browser crash reports, registered above the /api 404 catch-all. */
  registerClientErrorRoute(app);

  // Unknown /api paths get a JSON 404 instead of serveStatic's index.html. Must come after
  // every real route.
  app.use("/api", (_req, res) => {
    res.status(404).json({ message: "Endpoint not found" });
  });
  // Serve the React frontend when dist/public exists. Checked by directory rather than
  // NODE_ENV, which the platform does not set.
  const distPublic = path.resolve(__dirname, "public");
  if (fs.existsSync(distPublic)) {
    serveStatic(app);
    logger.info({ distPublic }, "Serving static frontend");
  } else {
    logger.info("No dist/public found — skipping static serving (dev mode)");
  }

  /*
   * Terminal error handler, registered last. Without it `next(err)` (for example from the body-size
   * limits) reaches Express's `finalhandler`, which returns a stack trace unless NODE_ENV is exactly
   * "production". See `terminalErrorHandler`.
   */
  app.use(terminalErrorHandler);

  /*
   * Boot is complete, so `/api/health` reports ready. Keep this last in the IIFE so no work runs
   * after the container is declared ready.
   */
  // A SIGTERM may have arrived while migrations ran; a draining process never turns ready.
  if (isDraining()) return;
  bootState = "ready";
  logger.info(
    { startedAt: PROCESS_STARTED_AT, bootSeconds: Math.round(process.uptime()) },
    "Boot complete — /api/health now reports ready",
  );
})().catch((err) => {
  /*
   * A fatal migration rethrows into here. Nothing awaits this IIFE and the unhandledRejection
   * guard keeps the process alive, so exit explicitly; otherwise the server listens with no
   * routes registered.
   */
  /*
   * Set before exiting so `/api/health` answers 500 ("will not come up") rather than 503.
   */
  bootState = "failed";
  logger.error({ err }, "[BOOT] Startup failed — exiting rather than serving without a verified schema");

  /*
   * Name the root cause in one line when it is recognisable (missing schema, wrong database,
   * bad credentials, firewall), since each migration above only logs its own symptom.
   */
  const diagnosis = diagnoseBootFailure(err);
  if (diagnosis) logger.error(`[BOOT] ${diagnosis}`);

  process.exit(1);
});

export { app, httpServer };
export default app;
