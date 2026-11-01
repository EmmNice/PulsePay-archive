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

// ── Global crash guards ───────────────────────────────────────────────────────
process.on("unhandledRejection", (reason: any) => {
  logger.error({ err: reason }, "[FATAL GUARD] Unhandled promise rejection — process kept alive");
});

process.on("uncaughtException", (err: Error) => {
  logger.error({ err }, "[FATAL GUARD] Uncaught exception — process kept alive");
});

const app: Express = express();
const httpServer = createServer(app);

// Trust the first proxy layer — required for correct client IP in rate
// limiters behind any reverse proxy.
app.set("trust proxy", 1);

// Behind Cloudflare, `req.ip` above is a Cloudflare edge. This makes it the visitor. See clientAddress.ts.
app.use(cloudflareClientIp);

/*
 * Behind CloudFront the request reaches us over plain HTTP (CloudFront to the load balancer), so
 * the load balancer says `X-Forwarded-Proto: http` even though the customer connected over HTTPS.
 * express-session then refuses to send the Secure session cookie and every sign-in looks
 * successful but the next request is unauthenticated. CloudFront writes its own
 * `CloudFront-Forwarded-Proto` header (customers cannot set it, and the load balancer only accepts
 * CloudFront), so it is the true scheme the customer used.
 */
app.use((req, _res, next) => {
  if (String(req.headers["cloudfront-forwarded-proto"] ?? "").toLowerCase() === "https") {
    req.headers["x-forwarded-proto"] = "https";
  }
  next();
});

/*
 * Stop announcing the framework.
 *
 * Express sends `X-Powered-By: Express` by default. It changes nothing about how
 * hard the platform is to break into, but it hands a scanner the one fact it needs
 * to pick a payload set, and there is no reason to volunteer it. Removing it costs
 * nothing.
 */
app.disable("x-powered-by");

// ── Cross-Origin Resource Sharing ─────────────────────────────────────────────
const _hardcodedOrigins = new Set([
  "https://pulsepay.com.ng",
  "https://www.pulsepay.com.ng",
  // The admin console. `staff.` is the current home (Cloudflare Pages); `admin.` is
  // kept alongside it so a cutover from the old Vercel host does not break mid-flight,
  // and so either name works. These are the credentialed cross-origin callers of the
  // API, so they are pinned in code rather than left to a dashboard variable — the same
  // reason the customer origins are here. Extra deployment/preview URLs still go in
  // CORS_ORIGINS.
  "https://staff.pulsepay.com.ng",
  "https://admin.pulsepay.com.ng",
]);

/**
 * Normalise a configured origin so it can actually match an `Origin` header.
 *
 * A browser's `Origin` is scheme + host + optional port, with NO path and NO
 * trailing slash. An operator copying a URL out of the address bar naturally
 * pastes `https://example.vercel.app/`, and the trailing slash makes the entry
 * unmatchable — the allowlist silently contains something no request can ever
 * equal. The live deployment was configured exactly that way, so its own admin
 * portal was not actually allowlisted, and the symptom is an opaque
 * "Failed to fetch" in the browser rather than anything naming CORS.
 *
 * The dangerous part is the fix people reach for next: faced with an allowlist
 * that "doesn't work", the temptation is to re-open the wildcard.
 */
function normaliseOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    // `new URL().origin` drops any path, query and trailing slash, and lowercases
    // the host — exactly the shape an Origin header arrives in.
    return new URL(trimmed).origin;
  } catch {
    // Not a parseable URL; fall back to stripping trailing slashes so a value like
    // "example.com/" is at least no worse than it was.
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
 * Production session cookies are `SameSite=None; Secure` (required for the
 * cross-origin admin portal), which means browsers DO attach them to cross-site
 * requests. Combined with `Access-Control-Allow-Credentials: true`, any origin
 * accepted here can issue authenticated requests as a logged-in user and read
 * the responses.
 *
 * This previously accepted `https://<anything>.vercel.app` and any localhost
 * port. Anyone can deploy a site to a free *.vercel.app subdomain, so that rule
 * let an attacker's page read a victim's balance, transactions and KYC data, and
 * issue state-changing requests, purely by getting them to visit a link.
 *
 * Exact matches only in production. Add deployment URLs to CORS_ORIGINS.
 */
/**
 * Dev conveniences are OPT-IN, not opt-out.
 *
 * Deriving this from `NODE_ENV !== "production"` is unsafe here: a hosting platform does not
 * set NODE_ENV automatically (see the note in the static-serving block below), so
 * an unset or misspelled value would silently re-open wildcard cross-origin
 * access on a live deployment. Observed exactly that — the wildcard was still
 * live in production because NODE_ENV was not the literal string "production".
 *
 * So the strict allowlist is the DEFAULT, and loosening it requires deliberately
 * setting NODE_ENV=development or ALLOW_DEV_CORS=true. A misconfiguration now
 * fails closed (a developer's localhost is blocked until they opt in) rather than
 * open (the whole internet can make credentialed requests).
 */
const _devCorsEnabled = isDevelopment || process.env.ALLOW_DEV_CORS === "true";

/**
 * Scoped suffix allowlist — CORS_ORIGIN_SUFFIXES, comma-separated.
 *
 * Exact origins alone are impractical for Vercel, whose preview hostnames change
 * on every deployment, so a purely exact allowlist means the admin portal breaks
 * on each deploy. But the old `*.vercel.app` regex was a security hole: anyone can
 * deploy to a free vercel.app subdomain and would then be allowed to make
 * credentialed requests.
 *
 * A suffix like `-your-team.vercel.app` threads that needle: Vercel puts the
 * owning team/user slug immediately before `.vercel.app`, and slugs are unique and
 * unclaimable, so the suffix is scoped to deployments YOU own.
 *
 * Guardrail: a careless suffix would recreate the wildcard, so values are
 * validated. `.vercel.app` and `vercel.app` are rejected — a suffix must carry at
 * least three labels with a non-empty leftmost one, i.e. it must name something
 * more specific than a registrable domain.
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
  // An Origin header is scheme + host [+ port] with no path; reject anything else
  // so a crafted value cannot smuggle the suffix into a path segment.
  if (host.includes("/") || host.includes("@")) return false;
  return _originSuffixes.some((s) => host.endsWith(s));
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  // Explicit allowlist: the hardcoded production hosts plus anything in CORS_ORIGINS.
  if (_hardcodedOrigins.has(origin)) return true;
  // Deployment-preview suffixes, scoped to origins the operator owns.
  if (matchesAllowedSuffix(origin)) return true;
  // Loose local-development patterns — only when explicitly opted in.
  if (_devCorsEnabled) {
    if (/^https?:\/\/localhost(:\d+)?$/.test(origin)) return true;
    if (/^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)) return true;
    /*
     * Deliberately NO hosting-platform wildcards here any more.
     *
     * This block used to also allow shared hosting-platform subdomains. Combined with
     * `Access-Control-Allow-Credentials: true` and production cookies at SameSite=None,
     * that handed full credentialed read access to whoever could register a free
     * subdomain on those hosts.
     *
     * It was gated behind ALLOW_DEV_CORS, which is a control that depends on nobody
     * ever setting one variable on a deployment serving real users. There is already
     * a correct mechanism for preview deployments: CORS_ORIGIN_SUFFIXES, which is
     * HTTPS-only, rejects path smuggling, and refuses any suffix less specific than
     * a registrable domain. Use that instead — `-your-team.vercel.app`, not
     * `.vercel.app`.
     *
     * localhost and 127.0.0.1 stay: they cannot be registered by a stranger.
     */
  }
  return false;
}

// Log the effective allowlist at boot: a frontend failing CORS is otherwise
// indistinguishable from the backend being down.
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
// A stray space in NODE_ENV silently disabled cookie Secure/SameSite=None, HSTS
// and production logging. Comparisons are now trimmed, but the value should still
// be corrected — startup validation and some tooling read it directly.
if (nodeEnvHasWhitespace) {
  console.warn(
    `[env] NODE_ENV is ${JSON.stringify(RAW_NODE_ENV)} — it has surrounding whitespace. ` +
    `Treating it as ${JSON.stringify(NORMALISED_NODE_ENV)}. Fix the variable: the raw value is ` +
    "still read by startup validation, so leaving it will keep causing confusing behaviour.",
  );
}
/*
 * A MISSING NODE_ENV is the other half of the same problem, and trimming does not
 * help with it: a platform that does not set the variable, so until somebody adds it by
 * hand `NODE_ENV === "production"` is false on a live deployment and cookies,
 * HSTS and the CSP all take their development branch. Production is now inferred
 * from the platform's own markers — say so, so it is not a silent inference.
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
 * ALLOW_TEST_MODE fabricates state a real customer would have to earn: skipping an
 * email OTP, revealing a fixed OTP, crediting a wallet with no payment behind it.
 * The production deployment was found running with it set, which left
 * /api/auth/test-verify reachable unauthenticated in production.
 *
 * The switches now also require a non-production environment, so the flag is
 * inert here — but it must be shouted about, because an operator who set it
 * believes those shortcuts are working and will otherwise not find out they are not.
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
 * ── ONE CANONICAL HOST ────────────────────────────────────────────────────────
 *
 * `www.pulsepay.com.ng` once answered with the hosting platform's own "Application not found" 404, on
 * every path, because the DNS record existed while the domain was never attached to the
 * service. A customer who types the `www` form — which is most people, and what a browser autocompletes
 * from an old bookmark — gets a bare JSON error from the platform, not from us.
 *
 * Two halves to the fix and this is the code half: once the hostname is routed here, it is redirected to
 * the apex rather than serving a second copy of the app. Serving both would mean two hostnames for one
 * product, which splits cookies (a session set on the apex is not sent to `www`), duplicates the origin
 * in CORS, and gives search engines two addresses for the same pages.
 *
 * ## Why 308 and not 301
 *
 * A 301 historically permits a client to convert POST into GET, which would silently turn a payment
 * request into a page load. 308 requires the method and body to be preserved. Almost no API traffic will
 * arrive on `www` — the clients are built against the apex — but "almost none" is the wrong basis for
 * choosing the status code that decides what happens to a stray POST.
 *
 * ## Why it is here, before CORS
 *
 * Nothing downstream should have to think about which hostname it was reached on. Placed above CORS,
 * sessions and the rate limiters, so a redirect costs no quota and cannot set a cookie on the wrong
 * host.
 */
const CANONICAL_HOST = "pulsepay.com.ng";

app.use((req, res, next) => {
  /*
   * `req.hostname` is derived from the Host/X-Forwarded-Host header with `trust proxy` set above, which
   * is exactly right here: the decision is about the name the CUSTOMER used, not about where the request
   * physically landed.
   */
  const host = (req.hostname || "").toLowerCase();
  if (host === `www.${CANONICAL_HOST}`) {
    /*
     * The query string is preserved and the path is taken verbatim from `req.originalUrl`, so a deep link
     * survives the redirect — landing everybody on the home page would lose the thing they clicked.
     */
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
    // X-Staff-Token / X-Staff-Challenge are the standalone staff console's cross-origin credentials
    // (the console is served from staff.pulsepay.com.ng and calls this API on another origin, where
    // Safari/iOS drop the third-party cookie). They MUST be allowed here or the browser blocks the
    // post-login session check and the console bounces back to the login screen. X-Admin-Token is
    // retained for the deprecated 410 endpoints so an old client gets a clean 410, not a CORS error.
    // Idempotency-Key is required by the audited balance-adjustment workflow. It is a request
    // correlation key, not a credential, but omitting it here makes browsers reject the preflight
    // before the server can enforce exactly-once execution. X-Staff-Step-Up carries the one-time
    // grant a staff member earns by confirming their Staff ID before
    // a sensitive console action — see staff/stepUp.ts.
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
 * CSRF: refuse state-changing /api/ requests that a browser reports as coming from an
 * untrusted origin. Uses the CORS allowlist above so the two cannot drift apart. Mounted
 * before the body parsers and the session so a forged request costs no parsing and never
 * touches the session. See csrfOriginGuard.ts for the full rule and its exemptions.
 */
app.use(csrfOriginGuard(isAllowedOrigin));

/*
 * ── Response compression ──────────────────────────────────────────────────────
 *
 * There was none. Every JSON response — including the transaction history, which is
 * the largest payload the product sends — went over the wire uncompressed. For a
 * customer on a Nigerian 3G connection that is the single largest avoidable cost in
 * the whole request path: transaction JSON is highly repetitive (the same field names
 * on every row) and typically compresses by 80-90%.
 *
 * Placed BEFORE the body parsers and all routes so it wraps every response, and after
 * CORS so a preflight is still answered without doing compression work.
 *
 * `threshold: 1024` — below about a kilobyte the gzip header plus the CPU cost is not
 * repaid, and most of our responses under that size are on latency-sensitive paths
 * (session checks, balance polls) where adding work would be a net loss.
 *
 * The `filter` is the part worth reading. `compression`'s default would happily
 * re-compress a PDF, and the statement route streams pdfkit output directly into the
 * socket — buffering that through gzip would both waste CPU on already-compact data
 * and interfere with the streaming behaviour that keeps memory flat. So anything that
 * is not text/JSON is passed through untouched, and a handler can opt out explicitly
 * with `X-No-Compression` if it ever needs to.
 */
/*
 * Request timing, first in the chain so it measures everything that follows —
 * compression, body parsing, the middleware stack and the handler.
 *
 * There was no HTTP timing of any kind before this: provider calls and cron jobs were
 * timed, but the thing customers actually wait for was not. "The app feels slow" could
 * not be turned into "this endpoint takes 3 seconds", which makes every optimisation
 * unverifiable. Records the route PATTERN only — never a populated URL, which in this
 * product can contain an account number or a user id.
 */
app.use(requestTiming);

app.use(
  compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.headers["x-no-compression"]) return false;
      const type = String(res.getHeader("Content-Type") ?? "");
      // Only the things that actually benefit. PDFs, images and octet-streams are
      // either already compressed or streamed.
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
 * ── JSON BODY LIMITS: small by default, large only where earned ───────────────
 *
 * This was a single `limit: "12mb"` applied to EVERY route, including the
 * unauthenticated ones (login, signup, forgot-password, client crash reports, the
 * public support form). Any of those would buffer and parse up to 12 MB per request
 * before a single line of application code ran, which is a cheap memory/CPU
 * amplification vector: the request is rate-limited by count, not by weight, so an
 * attacker got 120 × 12 MB per minute per IP of parser work for almost no cost.
 *
 * A financial JSON API does not need megabytes. `DEFAULT_JSON_LIMIT` is now the rule
 * and the large limit is the documented exception, which is the right way round.
 *
 * WHY 512kb rather than something tighter: it is a ~24× reduction that still leaves
 * generous headroom for the biggest legitimate non-image payload in the system — an
 * admin saving a whole biller-discount or product-map JSON object. Choosing a limit
 * so tight that a real admin save fails would trade a DoS vector for an outage.
 *
 * WHY `/api/kyc/tier1` is exempt: it carries the liveness selfie as a base64 string
 * in the JSON body (`req.body.image`, see the Tier-1 route), and base64 inflates by
 * 4/3. `biometricConfig.maxImageBytes` defaults to 3 MB, so the encoded form is
 * ~4 MB before any other field. `LARGE_JSON_LIMIT` covers that with slack, and
 * `app.ts`'s own test asserts the relationship holds so raising
 * FACIAL_MAX_IMAGE_BYTES cannot silently start rejecting valid selfies.
 *
 * ORDERING IS LOAD-BEARING. The exempt parser is mounted FIRST: body-parser marks
 * `req._body` once it has parsed, and every later parser skips an already-parsed
 * request. Mounted the other way round the 512kb parser would reject the selfie
 * before the generous one was ever consulted.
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
 * The same rawBody capture as the JSON parser above.
 *
 * The card issuer's and Resend's signatures are computed over the exact bytes we received,
 * and `verify` is the only hook that can see them. Without it here, a delivery sent
 * as application/x-www-form-urlencoded left `req.rawBody` undefined —
 * `createHmac().update(undefined)` throws inside the route's try/catch and becomes
 * a 500 rather than a clean 401, and any future verifier that treated a missing
 * body as "nothing to check" would fail OPEN. A provider chooses its own content
 * type; signature verification must not depend on which one it picked.
 */
app.use(
  express.urlencoded({
    extended: false,
    // Same conservative cap as JSON. Form-encoded deliveries here are provider
    // webhooks, which are small; there is no reason for this to be unbounded.
    limit: DEFAULT_JSON_LIMIT,
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

// Defensive HTTP headers
/*
 * Admin/customer isolation, before anything else reads the request.
 *
 * The shim first, so the session middleware downstream sees a renamed cookie under
 * its new name; then the host guard, so an admin path on the customer host is a 404
 * before any route, limiter or session lookup has considered it.
 */
app.use(legacySessionCookieShim);
/*
 * Mobile bearer tokens, translated into a session cookie for the session middleware.
 *
 * Here, and not later, because it MUST run before `getSession()` — which `setupAuth`
 * installs from `registerRoutes`, inside the boot IIFE below. Mounted after that, it
 * would do nothing: the session would already have been resolved from whatever cookie
 * the request did or did not carry.
 *
 * Next to `legacySessionCookieShim` because it is the same kind of operation for the
 * same kind of reason — present an already-verified credential under the name the
 * session middleware expects. See bearerSession.ts for why a bearer path that skipped
 * express-session would silently disable the step-up gate and idempotency on every
 * mobile money route.
 */
app.use(bearerSessionShim);
app.use(adminHostGuard);

app.use(securityHeaders);

/*
 * ── The healthcheck goes ABOVE the rate limiter, and that placement is the fix ──
 *
 * `generalApiLimiter` is backed by `PostgresRateLimitStore`, so with the limiter in front of
 * it every single healthcheck probe performed a DATABASE WRITE. A cold or slow Postgres —
 * exactly what a deploy hits, since the database is often waking up alongside the container
 * — therefore made the probe hang, and the platform failed a deploy whose build was fine.
 *
 * A readiness probe must not depend on the database. This one now touches nothing but a
 * module-level variable.
 *
 * Exempting it from the limiter is also correct on its own terms: the platform probes on a
 * short interval, and letting those probes consume a 120/minute-per-IP budget shared with
 * real traffic means a busy minute can throttle the healthcheck and fail a healthy deploy.
 */
/**
 * Boot state, and the healthcheck that reads it.
 *
 * ## The deploy failure this fixes
 *
 * `index.ts` calls `httpServer.listen()` as soon as this module is imported — it does not
 * await the boot IIFE below. So for as long as the ~24 migrations take, the process is
 * listening but NO route is registered, and `/api/health` (which used to live inside
 * `registerRoutes`) did not exist yet. The platform healthcheck got a bare Express 404,
 * treated the deploy as unhealthy, and with `healthcheckTimeout = 30` it gave up while the
 * migrations were still running.
 *
 * That is invisible in development and invisible in review: the build passes, the tests
 * pass, the container starts, the log says "Server listening". It only shows up as a
 * platform-level FAILED deploy with the previous release left serving — and it gets worse
 * every time a migration is added, which is precisely what the two failed deploys before
 * this change had in common.
 *
 * The docblock on the IIFE's `.catch` below already described this hazard for the case
 * where a migration THROWS. The case where migrations merely take a while was not covered.
 *
 * ## Why 503 rather than a cheerful 200
 *
 * Answering 200 while the routes do not exist would let the platform cut traffic over to a
 * container that 404s every API call — trading a failed deploy for a brief outage, which is
 * worse because it reaches customers. So this reports NOT READY until boot finishes, and
 * the load balancer health check grace period allows enough time for that to happen. The healthcheck is a readiness
 * probe; it should tell the truth and be given time, not be made to lie so it passes.
 */
type BootState = "booting" | "ready" | "failed" | "draining";
let bootState: BootState = "booting";

/**
 * Shutdown has begun (SIGTERM from the platform). `/api/health` answers 503 from here on so
 * nothing new is routed to this container while in-flight requests finish. One-way: a
 * draining process never becomes ready again, even if boot completes after the signal.
 */
export function beginDraining(): void {
  bootState = "draining";
}

function isDraining(): boolean {
  return bootState === "draining";
}
const PROCESS_STARTED_AT = new Date().toISOString();

/**
 * Registered BEFORE the boot IIFE, deliberately, so it can answer during boot.
 *
 * This is the canonical `/api/health`. Express matches the first registered handler, so
 * this one wins over anything later — which is the point: a healthcheck that only works
 * once everything else is ready cannot report on getting ready.
 */
app.get("/api/health", (_req, res) => {
  const body = {
    status: bootState === "ready" ? "ok" : bootState,
    commit: process.env.GIT_COMMIT_SHA?.slice(0, 7) ?? "unknown",
    branch: process.env.GIT_BRANCH ?? "unknown",
    /*
     * When this process started. A timestamp that has not moved after a deploy is the
     * clearest possible evidence that the deploy did not take effect.
     */
    startedAt: PROCESS_STARTED_AT,
    uptimeSeconds: Math.round(process.uptime()),
  };
  // 503 while booting: honest, and it keeps the platform from routing traffic to a
  // container whose routes do not exist yet. 500 when boot failed, so a crash-looping
  // container is distinguishable from a slow one.
  if (bootState === "ready") return res.json(body);
  return res.status(bootState === "failed" ? 500 : 503).json(body);
});

/*
 * Inbound provider webhooks get their own, much larger budget, mounted BEFORE the
 * general limiter so the ordering is obvious when reading top to bottom.
 *
 * `generalApiLimiter` also skips these paths itself (see `isInboundWebhookPath` in
 * security.ts), so the exemption does not depend on mount order — but a provider
 * delivery must never be answered `429` because a customer on the same NAT spent the
 * budget, and 9PSB stop after ten attempts.
 */
app.use("/api/webhooks/", webhookLimiter);

// General API rate limit — skips /api/webhooks/, which webhookLimiter covers.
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
  /*
   * Immediately after the renames, and before anything reads an account: label every
   * virtual account with the integration that opened it.
   *
   * Ordering matters twice over. It must run before `drizzle-kit push` would add the
   * column itself (push would fill every row with the 'legacy' default, including real
   * 9PSB accounts, and every customer's account number would appear to vanish). And it
   * must run before the first request, because the read paths now refuse to serve a row
   * that is not labelled 'psb' — an unlabelled database would look like nobody has an
   * account.
   */
  /*
   * The background-job schedule, first of all the migrations.
   *
   * Every scheduled job claims a row in this table before it runs, and a job that cannot claim does not
   * run — deliberately, because running without a claim is how two instances collide. So if this table
   * is missing, NOTHING in the background happens: no outbox drains, no Tier 2 reconciliation, no
   * compliance sweep, no vault auto-funding. That is a louder failure than any other migration here and
   * it gets its own message saying so.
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
   * The provider-tier mirror, immediately after — it adds columns to the same table and its
   * drift report reads `provider`, so it must not run before that column is populated.
   *
   * Logged rather than fatal. The columns only ever hold a copy of what the provider reports:
   * without them nothing can compare our tier against the bank's, which is the state the
   * platform was already in, so failing to add them is not worse than not serving at all.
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
   * Then make uniqueness a DATABASE guarantee: audit the duplicates, retire the ones
   * that are provably safe to retire, create the indexes, and verify they exist.
   *
   * Strictly after the provider migration, because every safe-resolution rule it
   * applies is expressed in terms of `provider` — "retire the retired provider's row,
   * keep the current one". Run before that column is populated and it would have no
   * basis on which to choose, and could retire the wrong row.
   *
   * Failure here is logged rather than fatal: an unenforced constraint also raises a
   * CRITICAL security event from inside the migration, which pages a human, and the
   * application-level guards hold money rather than misdirecting it in the meantime.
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
   * The suspense account for inbound credits that cannot be attributed to exactly one
   * customer. Must exist before the first webhook: the quarantine write happens inside
   * the handler's async block, after the provider has already been acked, so a missing
   * table there would lose the deposit — the precise failure this replaces.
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
   * Who an inbound credit came from — lets a bank-rail credit from another PulsePay customer show
   * as a PulsePay transfer. A failure here costs labels, never money: credits are written without it.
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
   * ── THE DOUBLE-ENTRY JOURNAL ────────────────────────────────────────────────
   *
   * Three steps, in this order, and the order matters.
   *
   * 1. DDL first. The posting trigger lives on `transactions`, so until this runs no money
   *    movement is journalled — and because the trigger is created by this migration, a
   *    deployment that has not run it simply has no journal rather than a broken one.
   *
   * 2. Backfill second, and it must be second: the trigger only fires on INSERT, so rows
   *    written before it existed have to be replayed. Guarded by `applied_migrations`, so
   *    the full-table scan happens once rather than on every boot.
   *
   * 3. Verification third, logged. This is the line that would have caught the ₦5,000
   *    continuity break on the day it happened instead of five days later.
   *
   * All three are non-fatal, matching every other migration here. An incomplete journal is
   * a reporting problem; the money paths are guarded independently and are unaffected by a
   * failure in any of this. Refusing to boot over an accounting mirror would convert a
   * reporting gap into an outage.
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
    // A discrepancy is logged at error level because every one of them is either missing
    // history or money that moved without a record. Neither should be read past.
    else logger.error({ verification }, line);
  } catch (e) {
    logger.error({ err: e }, "Ledger verification could not run");
  }
  /*
   * The indexes the hot read paths need. Uses CREATE INDEX CONCURRENTLY, so it does not
   * lock the tables it builds on — important because `transactions` is on every customer
   * read path and a plain CREATE INDEX would block the whole product for the duration.
   *
   * Deliberately NOT fatal: a missing index is a slow product, not a broken one, and
   * refusing to boot over one would turn a performance problem into an outage. Failures
   * are logged per index and `verify:performance-indexes` exits non-zero.
   */
  try {
    await runPerformanceIndexMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Performance-index migration FAILED — hot queries may fall back to sequential scans",
    );
  }
  // Revenue margin columns + fee-engine tables. Deploys do not run
  // `drizzle-kit push`, so these must be ensured here or the transfer path
  // writes to columns that do not exist. Logged loudly for the same reason.
  try {
    await runRevenueMarginMigrations();
  } catch (e) {
    logger.error({ err: e }, "Revenue margin migration FAILED — transfer fee logging may be broken");
  }
  // Normalise transfer pricing to a flat ₦50 and repair tier gaps / below-cost
  // token fees. Runs once, guarded, so later admin price changes are preserved.
  // Must run AFTER the revenue-margin migration, which guarantees the
  // admin_pricing_tiers and bank_controls tables exist.
  try {
    await runFlatPricingMigration();
  } catch (e) {
    logger.error({ err: e }, "Flat pricing migration FAILED — transfer fees may not match the intended ₦50");
  }
  /*
   * Realign transfer pricing onto the five canonical amount brackets.
   *
   * AFTER the flat-pricing migration on purpose: that one repairs gaps and below-cost token fees in
   * the old bands, and this one carries the resulting prices forward onto the canonical boundaries.
   * Running it first would carry forward figures the earlier migration was about to correct.
   *
   * Logged rather than fatal. A failure leaves the previous bands in place — which still price
   * transfers correctly, just not on the brackets the operator configured — whereas refusing to
   * boot would take the whole platform down over a pricing layout.
   */
  try {
    await runPricingBracketsMigration();
  } catch (e) {
    logger.error({ err: e }, "Pricing brackets migration FAILED — transfer pricing may still use the previous bands");
  }
  /*
   * FX snapshot columns on card_transactions + the FX settings rows.
   *
   * Logged rather than fatal, but note what a failure means: funding still works
   * and still converts correctly, it just cannot record the rate it used, so the
   * admin FX ledger and reversals fall back to the live rate for those rows.
   */
  try {
    await runCardFxMigrations();
  } catch (e) {
    logger.error({ err: e }, "Card FX migration FAILED — conversions will not record the rate they used");
  }
  /*
   * Swerv customer-sync and durable card-issuance state is required by routed
   * identity-promotion and money paths. Keep this ordered here, but fail boot closed:
   * serving without these tables would accept requests that cannot settle safely.
   */
  await runSwervMigrations();
  /*
   * Card balance drift + card funding reconciliation tables.
   *
   * Non-fatal, and for the opposite reason to a money table: these hold findings ABOUT money,
   * not money. Without them both sweeps degrade to logging and the system behaves as it did
   * before they existed — a loss of visibility. Refusing to boot would turn that into an
   * outage, which is a worse answer to the same fault.
   */
  try {
    await runCardReconciliationMigrations();
    await runWalletDriftMigrations();
    // The journal's own findings table. Same reasoning as the two above: findings, not money.
    await runLedgerIncidentMigrations();
    /*
     * Phase 2 stage 1: the constraint that a customer balance cannot change without a matching
     * journal entry. Installed in REPORT mode, so it records and alarms rather than refusing —
     * see migrate_ledger_authority.ts for why that sequencing is required rather than cautious.
     */
    await runLedgerAuthorityMigration();
    // Prepaid provider float tables. Kept for historical rows and for the next prepaid provider.
    await runVasPrepaidMigration();
    await runTransferReferenceMigration();
    /*
     * Where "this stuck transfer has already been raised" is remembered. It was an in-memory Set,
     * so a deploy re-alerted every pending transfer; same grouping as the rest here because it
     * holds a finding about a transfer, not money.
     */
    await runTransferEscalationMigration();
    /*
     * One reconciliation report per business day, and the `reporting_day` label that makes that
     * question answerable without knowing which timezone the close was anchored in at the time.
     */
    await runReconciliationUniquenessMigration();
    /*
     * The manual balance adjustment workflow. Grouped here with the other findings tables rather than
     * the money tables: it records DECISIONS about money, and the money itself still moves through
     * `wallets`/`transactions` under the existing locked-update and journal rules.
     */
    await runBalanceAdjustmentMigration();
    // A Vault pays no interest; clear the "7.00" old rows carried so it cannot resurface.
    await runVaultInterestZeroMigration();
    /*
     * The partner-side confirmations a name change waits on. Grouped here because the table holds
     * findings ABOUT a request rather than money, and because an approval that cannot read it should
     * refuse to approve rather than take the server down — see the readiness check in the review route.
     */
    await runNameChangeProviderStepsMigration();
  } catch (e) {
    logger.error(
      { err: e },
      "Card reconciliation migration FAILED — balance drift detection and funding reconciliation will not record",
    );
  }
  /*
   * Staged onboarding columns + contact_verifications, and the backfill that puts
   * every pre-existing customer at COMPLETE.
   *
   * A failure here is worse than most: without the backfill, existing verified
   * customers default to onboarding_step='ACCOUNT' and get sent back through
   * registration. Logged loudly, and the onboarding endpoints treat a missing
   * column as "not migrated" rather than "not onboarded".
   */
  try {
    await runOnboardingMigrations();
  } catch (e) {
    logger.error({ err: e }, "Onboarding migration FAILED — existing users may be routed back into onboarding");
  }
  /*
   * CHECK constraints on the columns that hold money.
   *
   * The backstop for the negative/NaN subscription amount: the application code is
   * fixed, and this makes the database refuse the shape regardless. Logged rather
   * than fatal — the app is safe without it because the route validates too — but
   * a failure here means the last line of defence is missing and should be chased.
   */
  try {
    await runWalletIntegrityMigration();
  } catch (e) {
    logger.error({ err: e }, "Wallet integrity constraints FAILED — money columns are unguarded at the database level");
  }
  /*
   * The table behind the QR code on every Statement of Account.
   *
   * Logged rather than fatal: statements are still issued without it, just without
   * a verification code (recordStatementIssue returns null and the renderer prints
   * "verification unavailable" instead of a QR). A customer being able to get their
   * statement matters more than the statement being machine-verifiable.
   */
  try {
    await runStatementVerificationMigration();
  } catch (e) {
    logger.error({ err: e }, "Statement verification migration FAILED — statements will be issued without QR verification codes");
  }
  /*
   * Unified support cases. Creates the three ticket tables and carries the four
   * previous support systems into them. Logged rather than fatal: a deploy that
   * cannot migrate old cases should still serve the app, because new tickets work
   * regardless and the old rows are only read, never destroyed.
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
   * Email channel on the support cases. Must run AFTER the support tables exist.
   *
   * Not fatal. Email is a channel into support, not the ledger: booting without it
   * costs the ability to open a case by email, which is strictly better than
   * refusing to serve wallets and transfers over it. The inbound route reports
   * itself unconfigured rather than half-working.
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
   * Payment idempotency. FATAL on failure, unlike the migrations above.
   *
   * Every money-moving route now claims a key before it moves anything, and
   * `idempotent()` answers a failed claim with 503 rather than proceeding
   * unprotected. So a missing table does not quietly disable idempotency — it
   * stops payments. Serving in that state would look like a total outage with no
   * obvious cause, and the alternative (degrade to unprotected) is precisely the
   * double-debit this exists to prevent. Refusing to boot is the honest failure.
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
    // Creates the fraud tables, backfills the compliance tables that no migration
    // ever declared, and installs the append-only triggers that the audit log was
    // documented as having but never actually had.
    //
    // Fail-closed: serving money routes with no fraud monitoring and a mutable
    // compliance trail is not an acceptable degraded mode for a regulated wallet.
    const fraud = await runFraudMigration();
    // Staff-raised suspicious-activity flags and their append-only review timeline.
    await runActivityFlagsMigration();
    /*
     * Admin staff records, AFTER the fraud migration.
     *
     * Ordering is load-bearing: the fraud migration installs the UPDATE/DELETE-blocking trigger on
     * `admin_audit_logs`, and this one briefly lifts it to stamp staff IDs onto historical rows. Run
     * the other way round, the stamping would succeed and then the trigger would be installed over
     * the top — which works, but only by accident, and would silently stop working if either
     * migration were reordered.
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
     * The standalone staff identity: its own tables and, once, the first super-admin.
     *
     * Fail-closed. The staff console is the ONLY route to administer the platform, and it is
     * reachable only by a staff account — serving with the staff tables absent would mean no
     * administrator could sign in at all. That is not an acceptable degraded mode, so a failure
     * here stops the boot the same way the audit-trail migration does.
     */
    await runStaffIdentityMigration();
  } catch (e) {
    logger.error({ err: e }, "Staff identity migration FAILED — refusing to serve without the staff authentication tables");
    throw e;
  }
  try {
    // Encrypts any remaining plaintext PAN and destroys every stored CVV.
    // Fail-closed for the same reason as the security migration: serving the card
    // product while payment credentials sit in plaintext is not an acceptable
    // degraded mode.
    await runCardPciMigration();
  } catch (e) {
    logger.error({ err: e }, "Card PCI migration failed — refusing to serve with unprotected card credentials at rest");
    throw e;
  }
  try {
    /*
     * Moves users.date_of_birth into users.date_of_birth_encrypted.
     *
     * Deliberately AFTER the card PCI migration: that one throws when
     * KYC_ENCRYPTION_KEY is missing or malformed, which is also the only realistic
     * way this one fails — so by the time it runs the key has been proven, and a
     * failure here is genuinely exceptional rather than the ordinary misconfiguration.
     *
     * Logged rather than fatal, unlike its neighbour. A failure leaves the table as it
     * was and `readDateOfBirth()` falls back to the plaintext column, so the degraded
     * mode is "still plaintext, everything works" — whereas refusing to boot would
     * trade a working bank for a column rename.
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
    // The subscription biller's at-most-once guarantee IS the partial unique index
    // this creates. Booting without it means a recurring debit whose only
    // protection against charging twice is control flow.
    await runSubscriptionDunningMigration();
    /*
     * Delivery targets, in the same block as the dunning columns because the biller writes
     * both on every renewal. If `delivery_status` is missing the attempt INSERT fails, and
     * that insert shares a transaction with the debit — so the charge rolls back. Nobody is
     * wrongly charged, but the biller is silently dead, which an operator must be told.
     */
    await runSubscriptionDeliveryMigration();
    /*
     * Premium VIP limit grants, in the same fatal block for a stronger reason than the two
     * above: `assertSpendWithinLimits` selects `premium_vip_daily_ngn` INSIDE the debit
     * transaction. If the column is absent that SELECT raises, the transaction rolls back,
     * and EVERY transfer on the platform fails — not just a VIP's. Failing at boot is the
     * only acceptable way to discover that.
     */
    await runLimitUpgradeMigration();
  } catch (e) {
    logger.error({ err: e }, "Subscription dunning migration FAILED — refusing to serve a recurring biller without its idempotency index");
    throw e;
  }
  try {
    // Lockout, restriction, cool-off, device and facial-verification columns. Every
    // one of them is read by a control that decides whether money may leave an
    // account; a missing column would make those checks silently no-op.
    await runAccountSecurityMigration();
  } catch (e) {
    logger.error({ err: e }, "Account security migration FAILED — refusing to serve without the lockout and restriction columns");
    throw e;
  }
  try {
    // Identity Vault + facial enrollment. NOT fatal: no money or login control reads these tables,
    // and onboarding writes to them best-effort. Without them the identity endpoints error and
    // facial enrollment cannot start; onboarding and payments are unaffected.
    await runIdentityVaultMigration();
  } catch (e) {
    logger.error({ err: e }, "Identity vault migration FAILED — identity vault and facial enrollment unavailable");
  }
  try {
    /*
     * Referral cash-reward columns and their operator controls.
     *
     * NOT fatal, unlike the migration above: no money-movement control reads these
     * columns, so a failure means the referral bonus does not work rather than that a
     * debit escapes a limit check. Refusing to boot the bank over a promotional table
     * would be the wrong trade.
     *
     * It is logged at error level anyway, because the failure is otherwise invisible:
     * `checkAndProcessMilestone` deliberately catches its own errors so a reward
     * failure cannot break the BVN verification that triggered it, which means a
     * missing column would leave every referral stuck at `pending` with nothing
     * surfacing except this line.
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
     * Biometric quick sign-in columns.
     *
     * Not fatal: quick sign-in stands in for the password, so without these
     * columns enrolment errors and customers sign in with their password exactly
     * as they do today. Nothing about money movement depends on it. Logged at
     * error level because the failure is otherwise invisible — the feature would
     * look implemented and silently never work.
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
     * Biometric authorisation of the TRANSACTION PIN — a separate credential from
     * quick sign-in above, in separate columns, on purpose. A login credential
     * must never authorise a payment.
     *
     * Not fatal, and the failure mode is the safe direction: with these columns
     * missing, enrolment errors, no grant is ever found, and every money-out
     * action asks for the 4-digit PIN — which is exactly today's behaviour. The
     * opposite failure, a debit proceeding without either factor, is not reachable
     * from here: `checkPinForDebit` requires a positive grant, so absent columns
     * mean absent grant mean PIN required.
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
     * HMAC request-signing columns — see requestSigning.ts.
     *
     * Not fatal, and the failure mode is the safe direction: with these columns
     * missing, no account can ever have a secret, `verifySignedRequest` finds
     * none for every account, and `requireSignedRequestIfEnrolled` lets every
     * request through exactly as it did before this feature existed. Nothing
     * about money movement depends on it.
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
     * `refresh_tokens` — mobile bearer authentication. See migrate_refresh_tokens.ts.
     *
     * Not fatal, and the failure mode is the safe direction: with the table missing,
     * `POST /api/auth/token` answers 503 `BEARER_UNAVAILABLE` and the app carries on
     * with the session cookie it uses today. Nothing about money movement depends on
     * it, and the cookie path does not read this table.
     *
     * The dangerous direction — bearer auth appearing to work while the table is
     * absent, i.e. a refresh token nobody recorded and nobody can revoke — is not
     * reachable: every mint writes a row, so a missing table makes minting fail rather
     * than succeed silently.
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
     * `active_sessions.device_model` — see migrate_device_model.ts.
     *
     * Not fatal, but the failure is worth the loud log: the inserts that would use this
     * column live inside `try {} catch (_) {}` blocks in the login handlers, so a missing
     * column does not break sign-in — it silently stops recording sessions, and
     * "Where you're signed in" empties out with nothing to say why.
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
     * Remove the cable/electricity entries from `biller_instant_discounts` — see
     * migrate_purge_utility_discounts.ts.
     *
     * Not fatal: nothing reads those keys any more, so a failure leaves the system exactly
     * where it already is. Logged at error level because a cleanup that silently did
     * nothing is indistinguishable from one that was not needed.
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
     * Translate the single flat utility fee into the per-biller map — see
     * migrate_per_biller_fees.ts.
     *
     * Not fatal, and the failure direction is safe: if it does not run,
     * `vas_convenience_fees` stays empty, `feeForBiller` finds no entry, and no
     * convenience fee is charged. Charging nothing because a pricing migration failed is
     * recoverable; charging a guess is not.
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
     * WebAuthn/Passkey columns — see webauthn.ts.
     *
     * Not fatal: this is the web equivalent of the mobile biometric-PIN
     * shortcut, not a replacement for the transaction PIN itself. With these
     * columns missing, no account can register a passkey, every step-up on web
     * falls back to the PIN pad, and nothing about money movement is affected.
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
     * push_devices, push_outbox, push_receipts — and the drop of push_subscriptions,
     * the Web Push table they replace.
     *
     * Deliberately NOT fatal, unlike the five above. Those guard money: idempotency,
     * fraud monitoring, card encryption, the biller's uniqueness index, the lockout
     * columns. Serving without them is worse than an outage. Push is not in that
     * category — an account that cannot send a notification still holds the customer's
     * money correctly, and refusing to boot would turn a silent notification into a
     * total outage.
     */
    await runPushDevicesMigration();
  } catch (e) {
    logger.error({ err: e }, "Push devices migration failed — notifications will not be delivered, continuing to serve");
  }

  try {
    /*
     * users.pnd_* and compliance_sync_logs — Post No Debit.
     *
     * Non-fatal, and the reasoning is worth stating because unlike push and email this one
     * guards money. `evaluateSpend` reads `pnd_restricted_at` through a SELECT that names
     * the column, so if the migration failed that SELECT throws — and both readers fail
     * CLOSED (`enforceKycLimits` answers 503, `assertSpendWithinLimits` rolls the debit
     * back). A failed migration therefore stops outbound money entirely rather than opening
     * a hole: loud, safe, and immediately obvious.
     *
     * Refusing to boot would achieve the same protection as a total outage instead of a
     * payments outage, and would also take down the inbound path — the half a restricted
     * account most needs to keep working.
     */
    await runPndMigration();
  } catch (e) {
    logger.error({ err: e }, "PND migration failed — outbound money movement will fail closed until this is fixed, continuing to serve");
  }

  try {
    /*
     * notifications rich columns — broadcast category, icon, CTA, banner, broadcast_id.
     *
     * Non-fatal, same category as push and email. `notifyUser` writes these columns, so a
     * failure here makes every in-app notification insert throw — and `notifyUser` catches its
     * own failures by design, so the cost is a missing feed row rather than a failed payment.
     * Every column is nullable with no backfill: an old row reads exactly as it does today,
     * because both clients still derive a category from `type` when `category` is null.
     */
    await runBroadcastMigration();
  } catch (e) {
    logger.error({ err: e }, "Broadcast column migration failed — in-app notifications will not be written, continuing to serve");
  }

  try {
    /*
     * email_broadcasts + users.broadcast_opt_out_at — the admin announcement archive and the
     * customer's opt-out.
     *
     * Non-fatal for the usual reason: nothing on the money path touches either object, so a
     * failure costs the admin console one screen rather than taking payments down.
     *
     * Safe to be non-fatal specifically because the opt-out fails CLOSED. The broadcast audience
     * query reads `broadcast_opt_out_at` directly, so a missing column makes that query throw and
     * the send refuse — it cannot silently mail customers who had opted out. If the column were
     * merely absent from a WHERE clause this would have to refuse to boot.
     */
    await runEmailBroadcastMigration();
  } catch (e) {
    logger.error({ err: e }, "Email broadcast migration failed — admin broadcasts unavailable, continuing to serve");
  }

  try {
    /*
     * The Email module — email_preferences, email_suppressions, email_campaigns, email_sends,
     * email_events, inbound_emails.
     *
     * Non-fatal for the same reason as the broadcast archive above: nothing on the money path reads
     * any of these, so a failure costs the admin console its Email screens rather than taking
     * payments down.
     *
     * Safe to be non-fatal specifically because consent fails CLOSED. `resolveEmailAudience` reads
     * `email_preferences` and `email_suppressions` directly, so a missing table makes the audience
     * query throw and the campaign refuse — it cannot silently mail customers who opted out, or an
     * address that has hard-bounced. If either were merely absent from a WHERE clause this would
     * have to refuse to boot.
     *
     * Note the CHECK constraints are added conditionally rather than with a swallowed error: if one
     * fails because existing data violates it — a stored opt-out of a required category — the
     * migration stops and says so. That case must be looked at, not skipped.
     */
    await runEmailModuleMigration();
  } catch (e) {
    logger.error({ err: e }, "Email module migration failed — admin Email screens unavailable, continuing to serve");
  }

  try {
    /*
     * high_value_flags — the compliance monitoring queue.
     *
     * Monitoring, not a control: nothing on the money path reads it and `assessHighValue`
     * swallows its own failures, so a failure here costs the queue its rows and a customer
     * their large-transaction email. It cannot let a payment through that should have been
     * stopped, which is the only thing that would justify refusing to boot.
     */
    await runHighValueMigration();
  } catch (e) {
    logger.error({ err: e }, "High-value flag migration failed — risk monitoring will not record, continuing to serve");
  }

  try {
    /*
     * email_outbox — durable queue for transactional email.
     *
     * Same category as push, and non-fatal for the same reason: an account that cannot
     * send an email still holds the customer's money correctly.
     *
     * The consequence of it failing is specific and worth naming: `queueEmail` logs and
     * returns an error rather than throwing, so every notification becomes a log line
     * instead of an email. That is the behaviour email already had everywhere before
     * this queue existed, so a failure here is a return to the old floor, not a new hole.
     */
    await runEmailOutboxMigration();
  } catch (e) {
    logger.error({ err: e }, "Email outbox migration failed — transactional email will not be queued, continuing to serve");
  }

  try {
    /*
     * transactions.bill_provider — which provider vended a given bill.
     *
     * Non-fatal, and it fails CLOSED rather than open. Without the column a fallback provider's
     * write-ahead claim throws BEFORE any HTTP call, and `runProviderChain` does not fall back on
     * a thrown error, so the only consequence is that the fallback does not vend.
     *
     * Refusing to boot would turn a fallback-provider outage into a total outage, including the
     * inbound money path, which is strictly worse than losing a redundancy.
     */
    await runBillProviderMigration();
    /*
     * Reconciliation state. Non-fatal for the same reason as the bill-provider column above: without
     * it the reconciler loses its bookkeeping, which is a visibility loss rather than a money loss.
     */
    await runReconciliationMigration();
    /*
     * The electricity token column. Non-fatal for the same reason: without it the meterToken webhook
     * declines to ack and 9PSB retries, so a missing column delays a token rather than losing one.
     */
    await runMeterTokenMigration();
  } catch (e) {
    logger.error({ err: e }, "bill_provider migration failed — the bills fallback will not vend, continuing to serve");
  }

  try {
    /*
     * support_kb_entries, support_handoffs — the AI support centre.
     *
     * Non-fatal, in the same category as push and Fin rather than the five that guard money.
     * No payment, transfer, card or KYC path reads either table: a failure costs the support
     * assistant its trainable answers and the handoff queue, and refusing to serve a customer
     * their balance because a knowledge-base table could not be created would be the wrong
     * trade. The assistant degrades to its built-in knowledge, which is what it had before.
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
     * users.identity_pending_since — the Tier 2 pending clock.
     *
     * Non-fatal, but a failure here is more serious than it looks, which is why it is
     * logged as an error rather than a warning. Without the column the reconciler falls
     * back to `updated_at`, and that is exactly the behaviour that let a customer sit on
     * "Under review" for a week: any unrelated row touch defers both the poll and the
     * alert. The upgrade path itself keeps working — nobody is blocked from submitting —
     * so refusing to boot would take the whole platform down to fix a monitoring defect.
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
     * qr_merchants, qr_codes.
     *
     * Non-fatal, and deliberately so: no existing money path reads these tables, so a
     * failure here costs the QR feature and nothing else. Refusing to boot would take
     * transfers, cards and KYC down to fix an acceptance feature.
     *
     * But the failure is logged as an error rather than a warning because of the ordering
     * risk it creates. 9PSB's `qr/merchant` has no counterpart for reading a merchant
     * back, so if registration succeeds at 9PSB and then the insert here fails, the
     * merchantNo exists only in their records and recovering it means asking them by
     * hand. The route guards against that by refusing to call 9PSB when the table is
     * missing — this log is how anyone finds out why QR went quiet.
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
     * business_verifications: the five customer-supplied fields 9PSB mark mandatory
     * for corporate onboarding.
     *
     * Non-fatal. Nothing that moves money reads these columns, so a failure costs
     * business onboarding and nothing else — refusing to boot would take transfers and
     * cards down to fix a KYB form.
     *
     * Logged as an error rather than a warning because the failure is silent from the
     * customer's side: the submit route would reject every application with a database
     * error it cannot explain, and the only symptom would be "I can't apply".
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
     * biller_brands — the telco/DISCO/cable catalogue, plus logo URLs.
     *
     * Non-fatal, and genuinely low-stakes: both clients carry a compiled-in copy of
     * this catalogue and fall back to it, so a failure here costs the remote logos and
     * the ability to correct a brand without an app release. Nothing about paying a
     * bill depends on it.
     *
     * A warning rather than an error for that reason — this is the one migration in
     * this list whose failure a customer would not notice.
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
     * bill_catalogue_* — the PulsePay-owned bill storefront and its provider mappings.
     *
     * Non-fatal, and the reason it can be is a deliberate property of the design rather than
     * optimism: when PulsePay has configured nothing for a biller, the storefront passes the
     * provider's catalogue straight through. So a failure here costs the ability to rename, reorder,
     * hide or re-map anything — it does not cost the ability to pay a bill, and the customer sees
     * exactly what they saw before this feature existed.
     *
     * An ERROR rather than a warning, unlike biller_brands above: that one degrades to compiled-in
     * tiles a customer would not notice, whereas this one silently strips an operator of a control
     * surface they will reasonably assume is working. Somebody should have to read this line.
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
     * The gift-card voucher table.
     *
     * NOT fail-closed, and `migrate_vouchers.ts` argues the trade at length. In short: vouchers are
     * one product behind `vouchers_enabled`, which ships false, so a missing table means vouchers
     * cannot be sold — whereas rethrowing here would take transfers, cards and bill payments down
     * with it.
     *
     * The safety that fail-closed would have bought is bought at the point of use instead: the
     * purchase path must confirm this table exists BEFORE it debits anybody, because the failure
     * shape otherwise is the worst available — wallet debited, voucher bought at the provider, code
     * arriving into a table that cannot store it.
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
     * Exact, funding-only provider transaction identity on card_transactions.
     *
     * Startup is intentionally read-only: deployment adds the columns and builds the unique index
     * CONCURRENTLY outside a transaction. Serving money writers without the valid/ready database
     * mutex would be unsafe, so verification failure still fails boot.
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
     * Card merchant identity.
     *
     * NOT the same severity as the biller brand migration above, despite sitting
     * next to it and looking similar. That one only affects whether a logo appears.
     * This one adds the merchant columns that `handleCardTransaction` writes on every
     * card purchase — so if it does not run, that INSERT fails, its retry fails, and
     * card spend silently stops being recorded while every health check stays green.
     *
     * Hence `error`, not `warn`: the consequence is lost financial records, and it
     * must not be filtered out with the decorative failures.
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
     * Saved funding cards. `warn`, not `error`: card funding goes through Flutterwave's
     * hosted link and does not read this table, so a failure here costs one-tap funding
     * and nothing else. Wallets still fund, money still moves.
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
     * The recurring-charge columns. `error`, not `warn`, for the same reason as the card
     * merchant migration next to it: `handleCardTransaction` WRITES these columns on every
     * card purchase, so if they are missing that INSERT fails, its retry fails, and card
     * spend stops being recorded while every health check stays green.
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
     * app_banners.placement — which surface a banner appears on.
     *
     * Non-fatal. A failure means the placement filter cannot be applied, and the
     * public route falls back to returning every active banner — so the home
     * carousel keeps working and the support notice area simply shows whatever is
     * active. Degraded, not broken, and nothing about money touches this.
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
     * `cta_type` / `cta_destination`, so a banner can open an app screen rather than only a web page.
     *
     * Non-fatal for the same reason as the placement columns above: on failure the banner routes fall
     * back to the previous behaviour (external `cta_url` only), which is exactly how every existing
     * banner already works. Degraded, not broken, and nothing about money touches this.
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
     * vault_payouts — vault withdrawals in flight.
     *
     * A withdrawal now writes a `pending` row here and a settlement pass credits it thirty
     * minutes later, so the customer has a window in which to cancel one they did not
     * authorise. See migrate_vault_payouts.ts for why `gross_amount` is the column that
     * matters.
     *
     * `error`, not `warn`, and deliberately not fatal. The withdraw path inserts into this
     * table inside the same transaction as the vault claim, so if the table is missing the
     * insert throws, the claim rolls back, and the vault is untouched — nobody is charged and
     * no principal is stranded. That is the safe direction, and refusing to boot over it would
     * take down balances, transfers and bills to protect one feature. But vault withdrawals are
     * entirely broken until this runs, and that must not be discovered from a support ticket.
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
     * Correct vaults withdrawn BEFORE the zeroing fix, which still report their old balance.
     *
     * Runs after the payout table exists, because it consults `vault_payouts` to leave a vault
     * with a hold in flight alone. Idempotent and non-fatal: on a healthy database it matches
     * nothing, and a repeat appearance in the logs means the write path has regressed.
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
     * Recurring wallet → vault funding: the schedule table, the per-occurrence table, and the two
     * unique indexes that make an occurrence executable exactly once.
     *
     * Runs after the payout migration purely for ordering tidiness — it does not depend on it.
     *
     * `error` and not fatal for the same reason as the payout table: the auto-fund worker claims from
     * `vault_auto_fund_schedules`, so if it is missing the claim throws, the worker logs and returns,
     * and no money moves. Everything else in the server keeps serving.
     *
     * The migration itself DOES throw if either unique index failed to apply, and that throw is
     * caught here. That is deliberate and the distinction matters: the tables missing is a feature
     * being unavailable, whereas the once-only index missing while the tables exist is a
     * double-debit waiting for the first retry. The migration refuses to report success in that
     * state, this logs it as an error, and the worker below still cannot double-charge because the
     * occurrence insert is in the same transaction as the money — but an operator needs to see it.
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
     * fin_budgets, fin_goals, fin_memory, fin_alerts_sent.
     *
     * These four were the only tables in the codebase created solely by runtime DDL on
     * first use (`ensureFinPlanningSchema`, 13 call sites) with nothing on the deploy path
     * asserting them — not `verify-migrations.mjs`, and not the Drizzle schema, which
     * omits them deliberately. On a fresh database the first customer to open the Fin tab
     * was the migration.
     *
     * Non-fatal, in the same category as push above rather than the five that guard money:
     * no payment, transfer, card or KYC path reads these tables, and `fin/schema.ts` is
     * still there to create them lazily if this fails. Losing the Fin tab is not worth
     * refusing to serve a customer their balance.
     *
     * BEFORE registerRoutes and therefore before the Fin watch cron is scheduled below —
     * that cron calls the lazy path, so running after it would make this migration's own
     * verification meaningless.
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
   * console mutation. Must be mounted BEFORE the routes it guards. See staff/stepUp.ts.
   */
  installStaffStepUp(app);

  await registerRoutes(httpServer, app);

  /*
   * The standalone staff console API, under /api/staff. Mounted alongside the customer routes but
   * sharing none of their auth: staff sign in with their own credentials, get their own session
   * cookie (scoped to /api/staff), and are authorised only by the roles on their staff account.
   */
  registerStaffRoutes(app);

  /*
   * ── Notification delivery ──────────────────────────────────────────────────
   *
   * Two passes, separate because Expo answers asynchronously.
   *
   * `drainOutbox` sends what is queued. `pollReceipts` asks what became of it — and
   * that second question is the only reliable source of dead tokens, because
   * DeviceNotRegistered normally arrives in a receipt minutes to hours after a send
   * that reported success.
   *
   * `scheduleJob` supplies the timeout guard and swallows errors, so neither pass can wedge the event
   * loop or take the process down. Neither runs on a request path.
   *
   * The drain interval is short because these are transaction alerts: a customer being
   * told about a debit two minutes later is fine, twenty is not. The receipt interval
   * is 30 minutes because Expo asks for at least 15 before a ticket is queried at all.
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
   * Was `runOnBoot: false`, which meant a deploy inside any 30-minute window pushed the next receipt
   * poll a full 30 minutes out — and deploys more often than that meant it never ran. It now attempts
   * on boot and the persisted schedule decides, so a restart cannot defer it and cannot repeat it.
   */
  scheduleJob(
    { name: "push-receipt-poll", intervalMs: 30 * 60_000, bootDelayMs: 20_000, jitterMs: 40_000, timeoutMs: 2 * 60_000 },
    async () => {
      await pollReceipts();
      await pruneSentOutbox();
    },
  );

  /*
   * Deliver queued email.
   *
   * Every 30 seconds, and not longer, because these are transaction notifications: a
   * debit alert that arrives half a minute after the debit is a receipt, and one that
   * arrives twenty minutes later is a fright. The pass is bounded to 100 rows, so it
   * cannot outrun its own interval no matter how deep the queue is.
   *
   * Pruning runs hourly rather than in the same tick — it deletes month-old delivered
   * rows, so running it 120 times an hour would be 120 no-op DELETEs an hour for the
   * life of the process.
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
   * Push queued account restrictions to their providers.
   *
   * Two minutes, and the interval is almost irrelevant: the local restriction is already
   * in force before this job ever runs, so what it is racing is only how quickly the
   * provider — and the compliance queue — learns about it. Runs on boot too, because a
   * deploy in the middle of a restriction being applied must not leave the row unattempted.
   */
  scheduleJob(
    { name: "restriction-sync", intervalMs: 2 * 60_000, bootDelayMs: 10_000, jitterMs: 10_000, critical: true },
    async () => {
      await drainRestrictionSync();
    },
  );

  /*
   * Re-measure cumulative spend against the current thresholds.
   *
   * The per-debit hook in `storage.debitWallet` catches a threshold crossed by SPENDING. It
   * cannot catch one crossed by the threshold itself MOVING — when compliance lowers a
   * figure, every existing customer needs re-evaluating against it, and nothing would do
   * that without this sweep. Hourly, because a compliance change should be reflected within
   * the hour and the windows measured are 24 hours and 30 days.
   *
   * It used to be `runOnBoot: false`, on the reasoning that a 500-account sweep during a cold start
   * buys nothing. True in itself, and it made this compliance control skippable: the interval restarted
   * with the process, so deploying more than once an hour meant the sweep never ran, and nothing
   * recorded that it hadn't. A lowered threshold could therefore go unapplied indefinitely.
   *
   * It now attempts on boot after a delay and runs only if genuinely overdue — so a cold start still
   * does not carry the sweep, but a run that is due is no longer lost. `critical` because this is the
   * only thing that re-rates existing customers against a changed threshold.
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
   * Ask 9PSB what became of Tier 2 upgrades whose webhook never arrived.
   *
   * `users.identityStatus = 'PENDING'` had exactly one exit: an inbound
   * `account_upgrade` webhook. No poll existed, `upgrade_status` was only ever
   * called from inside the webhook's own confirm(), and the admin KYC queue filters
   * on `kycStatus` — which a Tier 2 upgrade never sets. So a lost webhook left the
   * customer on "Under review" forever: unable to retry (the milestone is
   * intentionally non-interactive while pending), capped at Tier 1, no virtual card,
   * and invisible to staff. This is that missing exit.
   *
   * HOURLY, and it now ATTEMPTS ON BOOT.
   *
   * The interval is set from 9PSB's stated production approval window of 24 to 48
   * hours. It was 15 minutes, chosen before that was known, which meant every pending
   * customer was asked about roughly 100 to 200 times before their review could
   * plausibly have concluded — each one a billable provider call sharing the rate limit
   * with live transfers and name enquiries. Hourly cuts that fourfold and loses
   * nothing: this job exists to catch a LOST webhook, and detecting one within the hour
   * is far inside a two-day SLA.
   *
   * It was `runOnBoot: false`, so that a deploy did not open with a burst of provider traffic. That
   * reasoning was sound on its own and wrong in combination with `setInterval`: the hour restarted with
   * the process, so this job only ever ran if the server stayed up for a full uninterrupted hour. During
   * active work it did not, and a customer 9PSB had already approved stayed on "Under review" for a
   * fortnight — the exact failure this job exists to prevent, caused by the way it was scheduled.
   *
   * The boot burst is still avoided, by a delay plus jitter and by the persisted due-check: a restart
   * two minutes after a successful pass runs nothing. What a restart can no longer do is defer the pass
   * indefinitely.
   *
   * The timeout is ten minutes because a pass is up to 25 sequential `upgrade_status` calls against a
   * provider that can take tens of seconds each; at the old 60-second cap this job would have been
   * recorded as TIMEOUT on almost every run.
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
      /*
       * All five counts, because "examined 3, resolved 0" has three unrelated explanations — the
       * reviews are genuinely still open, the provider could not be reached, or the classification is
       * wrong — and they are indistinguishable from a single number.
       */
      return {
        records: outcome.examined,
        note:
          `examined=${outcome.examined} resolved=${outcome.resolved} pending=${outcome.stillPending} ` +
          `errors=${outcome.errors} stale=${outcome.stale}`,
      };
    },
  );

  /*
   * Deliver approved KYC tiers to Swerv every five seconds.
   *
   * This worker turns a verified Tier 2 account into a card-ready issuer customer. The queue
   * is written as part of the verification flow, and an empty pass is only an indexed due-row
   * query—there is no Swerv request when no work is due. Failed rows still obey their persisted
   * 1/5/15/60/240-minute backoff, while a fresh approval and the intentional Tier-1-to-Tier-2
   * second pass no longer wait behind a one-minute timer.
   *
   * `scheduleJob` provides the distributed lease, so multiple instances cannot drain
   * this non-idempotent provider queue concurrently. The five-row batch is bounded below this
   * job's 12-minute timeout even if Swerv's calls and one authentication retry all exhaust their
   * network deadlines; the scheduler lease lasts three times longer. Keep provider calls behind
   * this scheduler rather than starting an unclaimed drain from an HTTP handler.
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
   * Apply name changes whose hour has elapsed.
   *
   * Every two minutes, so the delay a customer actually experiences is 60–62 minutes
   * rather than the 60–65 a five-minute sweep would give. The query is a partial index
   * scan over the handful of rows with a schedule armed, not a scan of `users`.
   *
   * On boot as well as on the interval: a change armed at 14:00 and deployed over at 14:05
   * must still land. That is the entire reason this is a sweep rather than a one-hour
   * `setTimeout`, which no deploy would survive — see nameChangePromoter.ts.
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
           * The success sentence lives in profileChangeRequests.ts beside the failure one,
           * so the two halves of the customer-facing contract are defined together and
           * neither can drift into naming a partner, a provider or a technical cause.
           *
           * It is announced HERE and nowhere earlier, which is the whole reason this hook
           * exists: the name is armed at approval and becomes live an hour later, so a
           * past-tense message sent at approval time would be a claim the customer could
           * immediately disprove by opening their own profile. This fires after the write.
           */
          title: VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE,
          body: `Your account now shows ${firstName} ${lastName}.`,
          type: "success",
          channelId: "security",
          // Keyed on the name so a later change to a DIFFERENT name is still announced.
          dedupeKey: `name-change-live-${firstName}-${lastName}`.toLowerCase(),
        });
      },
      resync: async ({ userId, tier }) => {
        // Only now that the row holds the new name — see the promoter's docblock.
        await cardKyc.enqueueCardKycSync({ userId, tier, reason: "profile_name_change_applied" });
      },
      onCorrupt: ({ userId }) => {
        console.error(
          `[name-change-promote] user ${userId} had an effective time with no name; schedule cleared`,
        );
      },
      /*
       * A surface still holding the old name after a promotion.
       *
       * The card face is always reported: `virtual_cards.name_on_card` is embossed at the issuer
       * when the card is created and there is no rename API — only a reissue changes it. Logged
       * rather than hidden, because a customer whose name is corrected everywhere except the card
       * they show a merchant will ask about it, and support should not have to discover this.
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
   * Fin's proactive alerts.
   *
   * Hourly, and NOT on boot. The frequency is not what limits how much a customer hears —
   * `fin/alertPolicy.ts` does that, with one alert per sweep, three per rolling week, twenty
   * hours between any two, and nothing between 21:00 and 08:00 Lagos time. Hourly is simply
   * often enough that quiet hours defer an alert rather than losing it: a budget passed at
   * 23:00 is delivered soon after 08:00 instead of a day later.
   *
   * `runOnBoot` is false because a deploy would otherwise send every eligible alert at once,
   * and a restart loop would do it repeatedly. The claim row makes that safe rather than
   * duplicative, but "safe" is not the same as "sensible": nothing here is urgent to the
   * minute, and a customer should not learn that PulsePay has deployed by being notified.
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
    /*
     * Logged with the suppression reasons, always. A quiet system and a broken system look
     * identical from the outside, and the first question when somebody reports "Fin never tells
     * me anything" is whether the rules found nothing or the cap ate it.
     */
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
   * The pre-debit sweep — tell a customer their wallet is short BEFORE a recurring charge.
   *
   * ## Why this is separate from the biller
   *
   * The subscription biller answers "what is due now" and moves money. This answers "what is due
   * tomorrow" and moves none. Before it existed, the first time a subscription's amount was ever
   * compared against a wallet balance was inside the charge transaction on execution day — so an
   * underfunded customer's entire experience was: silence, a failed charge, silence, two retries,
   * silence, suspension. The engine sends no notifications of any kind.
   *
   * ## Hourly, and why that is not the same as hourly warnings
   *
   * The frequency here is resolution, not volume. `last_warned_cycle_key` claims the cycle before
   * anything is sent, so a customer is warned exactly once per charge no matter how often this
   * runs — and running hourly is what makes "24 hours before" mean roughly that, rather than
   * "somewhere in the day before".
   *
   * ## `runOnBoot` is TRUE, unlike fin-watch
   *
   * Deliberately the opposite choice, for a deliberately different reason. Fin's alerts are
   * observations that can wait; this one is a deadline the customer can still act on, and the
   * per-cycle claim makes a boot run idempotent. A deploy at 23:00 must not be the reason somebody
   * misses a renewal they had eight hours left to fund.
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
    /*
     * `funded` and `alreadyWarned` are logged alongside `warned`, because a sweep that sent nothing
     * has three completely different explanations — nobody is short, everybody was already told, or
     * it is broken — and without the counts they are indistinguishable in production.
     */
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
   * ── VAULT AUTO-FUNDING ──────────────────────────────────────────────────────
   *
   * Every five minutes, and `runOnBoot` left at its default of true.
   *
   * **Why five minutes and not sixty.** The customer picked a time — "09:00 on Mondays" — and the
   * interval is the granularity of that promise. An hourly pass would fund a 09:00 schedule at
   * anywhere up to 09:59, which is not what they asked for and is visible to them. Five minutes
   * costs one indexed query against a partial index over `status = 'active'`, which is the cheapest
   * thing in this file.
   *
   * **Why running on boot is safe here**, when card maintenance explicitly refuses to.
   * That job's comment says "NEVER run on boot to prevent double-charging on restart", and it is
   * right to be careful — but the protection it lacks is exactly what this feature has. An
   * occurrence's identity is derived from its scheduled instant, and the occurrence row is inserted
   * in the same transaction as the debit under a unique constraint. So a deploy loop that boots this
   * twenty times runs the claim twenty times and moves money once. A boot run is not merely
   * tolerable, it is how a schedule that came due during a deploy gets funded instead of waiting.
   *
   * **Why no replica guard.** There is none anywhere in this repo — no advisory lock, no leader
   * election — and this job does not need one for the same reason the subscription biller does not:
   * `runOneOccurrence` locks the schedule row `FOR UPDATE SKIP LOCKED` and the unique constraint is
   * the backstop, so N replicas firing simultaneously produce one debit. That is a property of the
   * SQL, not of the scheduling.
   *
   * **Why the notifications are outside the engine.** `notifyUser` must not run inside a money
   * transaction (its own docblock), so the engine returns outcomes and they are notified here — the
   * same split `startVaultPayoutSettlement` uses for its emails.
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

    /*
     * Counted by outcome, because "the pass did 40 things" has three completely different meanings —
     * money moved, wallets were short, or schedules stopped — and they are indistinguishable in
     * production without the breakdown. The same reasoning as the pre-debit sweep's log line above.
     */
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

  // ── Deep-link association documents — MUST stay above serveStatic ───────────
  // The mobile app claims https://pulsepay.com.ng/app on both platforms, and each
  // claim needs a document served from this domain to verify. serveStatic()'s
  // catch-all was answering both URLs with index.html at status 200, so the
  // verifiers got HTML instead of JSON and neither platform's links ever verified.
  // Order is the whole point: below serveStatic this route is unreachable.
  registerWellKnownRoutes(app);

  /*
   * Browser crash reports. Registered here, above the /api catch-all, so a report is
   * accepted rather than answered with "Endpoint not found" — a reporter that gets a 404
   * is indistinguishable from no reporter at all, which is the situation this replaces.
   */
  registerClientErrorRoute(app);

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
  // The platform does not set NODE_ENV=production by itself — it must be
  // declared explicitly, and omitting it caused "Cannot GET /" in production.
  const distPublic = path.resolve(__dirname, "public");
  if (fs.existsSync(distPublic)) {
    serveStatic(app);
    logger.info({ distPublic }, "Serving static frontend");
  } else {
    logger.info("No dist/public found — skipping static serving (dev mode)");
  }

  /*
   * The terminal error handler. LAST, and after serveStatic, so nothing can be
   * registered behind it.
   *
   * Until this existed there was no error-handling middleware in the application at
   * all, so any failure reaching `next(err)` — most importantly the body-size limits
   * above, which reject from middleware before a route runs — fell through to
   * Express's `finalhandler`. That answers `text/html` and includes the stack whenever
   * `NODE_ENV` is not byte-for-byte `"production"`, which is a condition this
   * deployment has already failed: `readiness.ts` carries a
   * `nodeEnvHasStrayWhitespace` check because the live value was once
   * `"production "`. Posting an oversized body to any endpoint returned a stack trace
   * with absolute container paths. See `terminalErrorHandler` for the measurements.
   */
  app.use(terminalErrorHandler);

  /*
   * Boot is complete: every migration has run and every route is registered. Only now does
   * `/api/health` report ready, which is the signal the platform waits for before sending
   * traffic here. Last statement in the IIFE on purpose — anything after it would be work
   * happening on a container already declared ready.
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
   * THE FATAL MIGRATIONS WERE NOT ACTUALLY FATAL WITHOUT THIS.
   *
   * Four migrations above deliberately rethrow, with comments explaining that serving
   * money routes without idempotency, fraud monitoring, card encryption or the
   * subscription biller's uniqueness index is worse than an outage. That reasoning was
   * right and the mechanism did not work.
   *
   * This IIFE is not awaited by anybody. A throw inside it became an unhandled
   * rejection, which the guard at the top of this file logs and then deliberately
   * survives — that guard exists so a stray runtime rejection cannot take a payment
   * server down, and it is worth keeping. The result was that a "fatal" migration
   * failure produced:
   *
   *   1. one ERROR line in the logs,
   *   2. a process that stayed up,
   *   3. `registerRoutes` never running, so NO /api route existed at all,
   *   4. `httpServer.listen()` in index.ts succeeding regardless, because it does not
   *      wait for this IIFE — so the log still said "Server listening".
   *
   * The load balancer health check hits /api/health, which is registered inside
   * `registerRoutes`, so the deploy would fail its healthcheck and the platform would
   * keep the previous release serving. Nothing would be down and nothing would alert:
   * exactly the silent-rollback failure that verify-bundle.mjs was written to catch,
   * reached by a different route. Merged work would sit undeployed behind a container
   * that starts, listens, and answers 404 to everything.
   *
   * Verified against a real Postgres: with an empty database the ALTERs threw, every
   * fatal migration failed, and the process still reported "Server listening".
   *
   * Exiting non-zero makes the intent real. The container dies, the platform reports a
   * crash rather than an unhealthy deploy, and the reason is the last thing in the log.
   */
  /*
   * Recorded before the exit, so that in the window between this catch and the process
   * actually dying, `/api/health` answers 500 rather than 503. The distinction matters to
   * whoever is looking: 503 means "still coming up, wait", 500 means "this will not come up,
   * stop waiting and read the log".
   */
  bootState = "failed";
  logger.error({ err }, "[BOOT] Startup failed — exiting rather than serving without a verified schema");

  /*
   * Say WHY, in one line, when the cause is recognisable.
   *
   * Every migration above logs its own failure, so a single root cause produces a dozen
   * lines of consequence with the cause nowhere among them. During a provider migration
   * that log cost two rounds of guessing before the actual problem — first an unparseable
   * connection string, then a closed security group — was identified. The remedies for a
   * missing schema, a wrong database name, bad credentials and a firewall are completely
   * different, so naming which one it is saves the next person that time.
   */
  const diagnosis = diagnoseBootFailure(err);
  if (diagnosis) logger.error(`[BOOT] ${diagnosis}`);

  process.exit(1);
});

export { app, httpServer };
export default app;
