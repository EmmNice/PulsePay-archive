/**
 * PulsePay Security Layer
 * - Rate limiting (general API, financial endpoints, auth)
 * - Duplicate transaction prevention
 * - Webhook IP allowlist (generic, opt-in)
 * - HTTP security response headers
 */

import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { isProduction as isProductionEnv } from "./env";
import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";
import { sharedRateLimitStore } from "./rateLimitStore.js";
import { verifyAdminChallengeToken } from "./admin-token.js";

// ── Rate Limiters ─────────────────────────────────────────────────────────────

/**
 * Is this an inbound provider webhook? Used to keep provider deliveries out of the
 * customer-facing rate budget.
 *
 * Reads `originalUrl`, not `path`. `generalApiLimiter` is mounted with
 * `app.use("/api/", …)`, and inside a mounted handler Express rewrites `req.url` —
 * and therefore `req.path` — relative to the mount point, so `req.path` there is
 * `/webhooks/psb`, not `/api/webhooks/psb`. Testing `path` would silently never
 * match and the exemption would do nothing. `originalUrl` is the untouched
 * request target.
 *
 * The query string is stripped before comparing, because 9PSB's documented
 * upgrade URL carries `?event=account-upgrade`.
 */
function isInboundWebhookPath(req: Request): boolean {
  const target = String((req as any).originalUrl ?? req.url ?? "");
  const pathOnly = target.split("?")[0] ?? "";
  return pathOnly.startsWith("/api/webhooks/");
}

/**
 * General API guard — 120 requests / minute per IP.
 *
 * ── WHY INBOUND WEBHOOKS ARE EXEMPT ──────────────────────────────────────────
 *
 * This is mounted on all of `/api/`, which included `/api/webhooks/*`. A provider
 * is not a customer, and sharing one 120/minute per-IP budget between the two is
 * wrong in both directions.
 *
 * The concrete failure: 9PSB deliver from a small set of egress addresses (they
 * offered a maximum of three production IPs) and retry each undelivered event up
 * to ten times — WaaS v3.1 §9 raised this from five. A batch of account upgrades
 * approved together, or any retry storm, therefore arrives as a burst from ONE IP
 * and is answered `429` once the shared budget is gone. From 9PSB's side that is
 * indistinguishable from us being down: the notification failed, and after ten
 * attempts they stop. Nothing in our own logs would explain it either, because the
 * limiter answers before the webhook handler runs, so no receipt row is written and
 * no security event is raised.
 *
 * Worse, the budget is shared with ordinary traffic from the same address, so the
 * threshold that drops a customer's upgrade has nothing to do with webhooks at all.
 *
 * Webhooks are not left unlimited — see `webhookLimiter`, which gives them a
 * separate and much larger allowance. They are also independently protected in ways
 * customer routes are not: Basic auth that fails closed, an optional IP allowlist,
 * and an idempotency mutex that makes a replayed delivery a no-op.
 */
export const generalApiLimiter = rateLimit({
  store: sharedRateLimitStore("general"),
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests — please slow down." },
  skip: isInboundWebhookPath,
});

/**
 * Inbound provider webhook guard — 600 requests / minute per IP.
 *
 * Generous on purpose. The job here is only to stop an unbounded flood from
 * exhausting the process; it is NOT to police a provider's delivery rate, because
 * every request it rejects is a notification about real money or a real KYC outcome
 * that we then have to chase.
 *
 * 600/minute comfortably clears the worst realistic burst (a batch of approvals,
 * each retried ten times) while still bounding the damage from a runaway loop. Kept
 * as its own store bucket so webhook volume and customer volume can be read apart.
 */
export const webhookLimiter = rateLimit({
  store: sharedRateLimitStore("webhook"),
  windowMs: 60_000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many webhook deliveries — please retry." },
});

/**
 * Financial endpoint guard — 10 requests / minute per authenticated user.
 * Applies to: airtime, data, cable, electricity, all transfers.
 */
export const financialLimiter = rateLimit({
  store: sharedRateLimitStore("financial"),
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  // Financial routes are always behind isAuthenticated, so userId is always set.
  // Avoid req.ip to sidestep express-rate-limit's ERR_ERL_KEY_GEN_IPV6 warning.
  keyGenerator: (req: any) =>
    req.session?.userId ?? req.localUser?.id ?? "unauthenticated",
  message: {
    message: "Too many financial requests. Please wait a minute before trying again.",
  },
});

/**
 * PIN-verification guard — 30 checks / 5 minutes per user, in its OWN bucket.
 *
 * ## Why this exists rather than reusing `financialLimiter`
 *
 * `financialLimiter` is **10 requests per minute, shared across every money route**. Putting
 * `/api/pin/verify` in that bucket was a mistake with a real cost: the card-section PIN gate
 * calls verify on every entry to the Cards tab, so a customer moving around their cards spent
 * the shared budget on *view* traffic — and the next thing they did, funding or withdrawing,
 * was refused. It presented as the PIN screen simply not responding, which is exactly how it
 * was reported.
 *
 * A view gate and a wallet debit have no business drawing on one allowance. Money routes keep
 * the tight shared budget; opening a screen gets its own, sized for navigation.
 *
 * ## Why 30 / 5 minutes is still a real limit
 *
 * The control against PIN GUESSING is not this — it is `verifyTransferPin`'s attempt counter,
 * which locks money-out for 24 hours after four wrong entries, and that lock is per account and
 * survives any rate window. This limiter is defence in depth against automated hammering, so it
 * only has to be generous enough for a human navigating an app and mean enough to stop a script.
 */
export const pinVerifyLimiter = rateLimit({
  store: sharedRateLimitStore("pin-verify"),
  windowMs: 5 * 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    req.session?.userId ?? req.localUser?.id ?? "unauthenticated",
  message: {
    message: "Too many PIN checks. Please wait a few minutes and try again.",
  },
});

/**
 * Face-check sheet (identity/verificationRoutes.ts): 120 calls / 5 minutes per user, in its OWN
 * bucket. The app polls `/confirm` while bytID decides, so sharing `financialLimiter` (10/min across
 * every money route) refused the polling and then the payment the check was for. Tries are bounded
 * elsewhere: 3 per challenge, and 3 failed challenges in 24 hours stop new checks.
 */
export const identityVerificationLimiter = rateLimit({
  store: sharedRateLimitStore("identity-verification"),
  windowMs: 5 * 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    req.session?.userId ?? req.localUser?.id ?? "unauthenticated",
  message: {
    message: "Too many face-check requests. Please wait a few minutes and try again.",
  },
});

/**
 * Emergency Lock face check on the login screen (security/routes.ts /api/auth/locked/face/*):
 * 60 calls / 10 minutes per network, in its own bucket. There is no signed-in user yet, so it is
 * keyed by IP; the app polls the confirm call while bytID decides. Tries are limited elsewhere
 * (3 face checks per sign-in).
 */
export const lockedSignInLimiter = rateLimit({
  store: sharedRateLimitStore("locked-sign-in"),
  windowMs: 10 * 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => ipKeyGenerator(String(req.ip ?? "unknown")),
  message: { message: "Too many attempts. Please wait a few minutes and try again." },
});

/** Auth endpoint guard — 10 attempts per 15 minutes per IP */
export const authLimiter = rateLimit({
  store: sharedRateLimitStore("auth"),
  windowMs: 15 * 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    message: "Too many sign-in attempts. Please try again in 15 minutes.",
  },
});

/**
 * Account-resolution guard — 20 lookups / 5 minutes per authenticated user.
 *
 * Applies to `/api/users/by-account` and `/api/transfers/resolve-account`: both
 * take an account number and hand back the holder's name (and, on the older
 * route, historically their email — see the fix in the same change that added
 * this limiter). A legitimate transfer resolves one account, occasionally
 * retyped; the blanket 120/minute general limiter was never tuned for a
 * PII-disclosing lookup specifically, and left an attacker with a list of
 * account numbers from elsewhere free to resolve names against all of them at
 * up to 120 attempts per minute per IP with no additional friction.
 *
 * Keyed per authenticated user, not per IP — both routes already require a
 * session, and a per-IP key would let an attacker spread the same scrape
 * across several accounts (or several NAT'd customers behind one IP) to reset
 * the window.
 */
/** Bulk CSV exports, per staff account. */
export const exportLimiter = rateLimit({
  store: sharedRateLimitStore("admin-export"),
  windowMs: 60 * 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => req.staff?.id ?? req.localUser?.id ?? "unauthenticated",
  message: { message: "Export limit reached. Please try again later." },
});

export const MAX_EXPORT_DAYS = 366;

/**
 * Stop a spreadsheet treating a cell as a formula. Customer-controlled text (names, transfer
 * notes) starting with = + - @ or a control character is prefixed with a quote.
 */
export function neutraliseCsvFormula(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

export const accountLookupLimiter = rateLimit({
  store: sharedRateLimitStore("account-lookup"),
  windowMs: 5 * 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    req.session?.userId ?? req.localUser?.id ?? "unauthenticated",
  message: {
    message: "Too many account lookups. Please wait a few minutes before trying again.",
  },
});

// ── Duplicate Transaction Prevention ─────────────────────────────────────────
//
// REMOVED 2026-08-12. Three helpers lived here — checkDuplicateUtilityTx,
// checkDuplicateExternalTransfer, checkDuplicateInternalTransfer — each running
// an unlocked SELECT for "same amount to the same counterparty in the last 120
// seconds" and answering 429 DUPLICATE_TRANSACTION.
//
// They were wrong in both directions. A customer who genuinely meant to send the
// same amount to the same person twice was refused, and because the SELECT ran
// on the top-level `db` handle rather than inside the transaction that performed
// the debit, two simultaneous submissions could both observe "no duplicate" and
// both pay. With no unique constraint anywhere on the transactions table, nothing
// downstream caught it. The window made double-payment unlikely, not impossible.
//
// Replaced by idempotency.ts, which lets the client state whether a request is a
// retry or a new payment, and enforces it with a UNIQUE index instead of a
// timing heuristic. See the header of that file for the full reasoning.

// ── Webhook source-IP allowlist (generic, opt-in) ─────────────────────────────
//
// The Monnify-specific allowlist was removed with Monnify (2026-08-12).
//
// Current providers authenticate differently:
//   • Flutterwave — `verif-hash` header matched against FLW_SECRET_HASH.
//     Flutterwave does not publish a stable egress IP range, so IP pinning is
//     NOT used for it. Signature verification is the control.
//   • 9PSB — requires OUR egress IP to be whitelisted on THEIR side. That is a
//     network/deployment concern, not an application-level check, and is
//     deliberately not implemented as a request filter here.
//
// This helper remains for any future provider that does publish fixed source
// IPs. It is a strict no-op unless both the env flag and a non-empty IP list
// are supplied, so it can never silently block traffic.
//
// Configure with:
//   WEBHOOK_IP_ALLOWLIST_ENABLED=true
//   WEBHOOK_ALLOWED_IPS=1.2.3.4,5.6.7.8
export function webhookIpAllowlist(req: Request, res: Response, next: NextFunction): void {
  if (process.env.WEBHOOK_IP_ALLOWLIST_ENABLED !== "true") return next();

  const allowed = new Set(
    (process.env.WEBHOOK_ALLOWED_IPS ?? "")
      .split(",")
      .map((ip) => ip.trim())
      .filter(Boolean),
  );
  // Fail CLOSED. This previously failed open, reasoning that an empty allowlist
  // would reject every webhook and stop inbound settlement. That turned a
  // misconfiguration into a silent removal of the control: an operator who set
  // WEBHOOK_IP_ALLOWLIST_ENABLED=true believed IP filtering was active while it
  // was doing nothing, and the only signal was one warning line in the logs.
  //
  // A security control that disables itself when misconfigured is worse than one
  // that is switched off deliberately, because it misrepresents the deployment's
  // posture. Enabling the flag without a list is now a hard 503, which is loud,
  // immediate, and fixed by either supplying the list or unsetting the flag.
  // Inbound credits are not lost: 9PSB and Flutterwave both retry on 5xx.
  if (allowed.size === 0) {
    console.error(
      "[Webhook] WEBHOOK_IP_ALLOWLIST_ENABLED=true but WEBHOOK_ALLOWED_IPS is empty — " +
        "rejecting webhooks rather than silently disabling the allowlist. " +
        "Set WEBHOOK_ALLOWED_IPS, or unset WEBHOOK_IP_ALLOWLIST_ENABLED.",
    );
    res.status(503).json({ message: "Webhook allowlist misconfigured" });
    return;
  }

  /*
   * Use Express's own resolved client IP, not the raw header.
   *
   * This read the LEFT-MOST `X-Forwarded-For` entry directly. That entry is
   * whatever the client chose to send — the proxy appends, it does not replace —
   * so any caller could put an allowlisted provider IP in the header and walk
   * straight through the allowlist. `req.ip` is derived by Express using the
   * configured `trust proxy` depth (1 hop, set in app.ts), which is the whole
   * point of that setting: it counts back from the right, past only the hops we
   * actually trust, so a spoofed left-most value is ignored.
   */
  const clientIp = req.ip ?? "";
  if (!allowed.has(clientIp)) {
    console.warn(`[Webhook] IP not in allowlist — blocked: ${clientIp}`);
    res.status(403).json({ message: "Forbidden" });
    return;
  }
  next();
}

/** OTP / verification code guard — 5 requests per 10 minutes per IP */
export const otpLimiter = rateLimit({
  store: sharedRateLimitStore("otp"),
  windowMs: 10 * 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many OTP requests. Please wait 10 minutes before trying again." },
});

/**
 * Public complaint guard — 5 submissions per hour per IP.
 *
 * `POST /api/support/contact` is deliberately unauthenticated: a visitor who
 * cannot log in still needs to reach a human. But it had no rate limit at all, and
 * every call creates a real ticket in the same queue an agent works AND sends
 * notification mail. Ten requests in a row all returned 201 on the live
 * deployment.
 *
 * That is three things at once: a way to bury genuine customer complaints under
 * noise, unbounded attacker-controlled rows in the database, and an
 * email-amplification vector aimed at the platform's own support inbox — which is
 * also the address that receives critical security alerts.
 *
 * Five an hour is more than any real person needs and low enough that flooding
 * requires a botnet rather than a shell loop.
 */
export const publicSupportLimiter = rateLimit({
  store: sharedRateLimitStore("public-support"),
  windowMs: 60 * 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    message:
      "You have submitted several messages already. Our team will respond to the ones we have — " +
      "please wait before sending another.",
  },
});

/**
 * Authenticated support chat guard — 20 messages per minute per IP.
 *
 * `POST /api/support/chat` is behind `isAuthenticated` but every call triggers
 * an OpenAI request and potentially creates a ticket + escalation. Without a
 * throttle, a motivated user with a valid token could drive unbounded AI cost
 * and fill the ticket queue. Twenty per minute is generous for real conversation
 * (no one types faster than ~3 messages per minute) and blocks scripted abuse.
 */
export const supportChatLimiter = rateLimit({
  store: sharedRateLimitStore("support-chat"),
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { reply: "Too many requests. Please wait a moment before sending another message." },
});

/**
 * Statement verification guard — 30 lookups per 10 minutes per IP.
 *
 * `GET /api/statements/verify/:reference` is unauthenticated by necessity: the
 * person checking a statement is a landlord or an employer, who has no PulsePay
 * account. The reference is 16 CSPRNG characters from a 31-symbol alphabet, so
 * guessing one is not a practical attack — but an unauthenticated endpoint that
 * returns a balance should not be enumerable at 120 requests a minute either.
 *
 * Thirty is generous for the real use (one person, one code, perhaps mistyped once
 * or twice) and useless for a search.
 */
export const statementVerifyLimiter = rateLimit({
  store: sharedRateLimitStore("statement-verify"),
  windowMs: 10 * 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    message: "Too many verification attempts. Please wait a few minutes and try again.",
  },
});

/**
 * Browser crash-report guard — 20 reports per 5 minutes per IP.
 *
 * `POST /api/client-error` is unauthenticated by necessity: the error boundary wraps the
 * sign-in screen, and a crash on the way to logging in is the one that costs the most to
 * lose. That makes it an open, write-shaped endpoint, so it needs its own ceiling rather
 * than only the general one.
 *
 * Twenty per five minutes is sized for the worst honest case — a render loop where a
 * component throws, remounts and throws again a few times before the customer gives up —
 * and far too low to grow the event table from a shell loop.
 *
 * Exceeding it is not worth a message: the client ignores the response body entirely (see
 * clientErrors.ts), and a human never sees this endpoint.
 */
export const clientErrorLimiter = rateLimit({
  store: sharedRateLimitStore("client-error"),
  windowMs: 5 * 60_000,
  max: 20,
  standardHeaders: false,
  legacyHeaders: false,
});

/** Registration guard — 5 new accounts per hour per IP */
export const registrationLimiter = rateLimit({
  store: sharedRateLimitStore("registration"),
  windowMs: 60 * 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many accounts created from this IP. Please try again later." },
});

// ── HTTP Security Response Headers ────────────────────────────────────────────

/**
 * Content-Security-Policy — restricts which sources browsers will load.
 * In development we allow 'unsafe-inline' and 'unsafe-eval' for Vite HMR.
 * In production these are omitted for a stricter baseline.
 */
/**
 * The one page that runs a third-party biometric SDK: the face-capture page.
 *
 * Its policy is widened ONLY on this path, and only to Smile ID's own origins: the SDK script
 * comes from cdn.usesmileid.com and opens its capture flow in an iframe that needs the camera.
 * Every other page keeps `camera=()` and the default-src-only frame policy.
 */
export const FACE_CAPTURE_PATH = "/identity/face-capture";
const SMILE_ORIGINS = [
  "https://cdn.usesmileid.com",
  "https://*.usesmileid.com",
  "https://*.smileidentity.com",
];

export function isFaceCapturePath(path: string): boolean {
  return path === FACE_CAPTURE_PATH || path === `${FACE_CAPTURE_PATH}/`;
}

export function buildFaceCaptureCsp(): string {
  const smile = SMILE_ORIGINS.join(" ");
  return [
    `default-src 'self'`,
    `script-src 'self' ${smile}`,
    `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com ${smile}`,
    `font-src 'self' https://fonts.gstatic.com ${smile}`,
    `img-src 'self' data: blob: https:`,
    `media-src 'self' blob: mediastream:`,
    `connect-src 'self' ${smile}`,
    `frame-src ${smile}`,
    `worker-src 'self' blob:`,
    `frame-ancestors 'none'`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `upgrade-insecure-requests`,
  ].join("; ");
}

export const FACE_CAPTURE_PERMISSIONS_POLICY =
  `geolocation=(), microphone=(), payment=(), camera=(self "https://cdn.usesmileid.com" "https://*.usesmileid.com" "https://*.smileidentity.com")`;

function buildCsp(): string {
  /*
   * `isProductionEnv`, not a raw NODE_ENV comparison.
   *
   * This read `process.env.NODE_ENV !== "production"` while the HSTS header a few
   * lines below used the normalised `isProductionEnv`. The live deployment has run
   * with NODE_ENV set to "production " — with a trailing space; see the comments in
   * env.ts and app.ts — and under that value the two disagree: HSTS was sent, and
   * this function took the DEVELOPMENT branch and shipped
   * `script-src 'self' 'unsafe-inline' 'unsafe-eval'` plus `connect-src https:`.
   *
   * The strongest XSS mitigation in the application, disabled in production by one
   * whitespace character, in the last place still reading the raw value.
   */
  const isDev = !isProductionEnv;
  const scriptSrc = isDev
    ? "'self' 'unsafe-inline' 'unsafe-eval'"
    : "'self'";
  const connectSrc = isDev
    ? "'self' ws: wss: https:"
    : "'self' https:";
  return [
    `default-src 'self'`,
    `script-src ${scriptSrc}`,
    `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`,
    `font-src 'self' https://fonts.gstatic.com`,
    `img-src 'self' data: https:`,
    // Fin's voice: each clip is fetched from this origin and played from a blob: URL.
    `media-src 'self' blob: data:`,
    `connect-src ${connectSrc}`,
    `frame-ancestors 'none'`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `upgrade-insecure-requests`,
  ].join("; ");
}

/**
 * Applies standard defensive HTTP headers to every response.
 * Mount this before all routes in server/index.ts.
 */
export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  // Prevent MIME-type sniffing
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Disallow embedding in iframes (clickjacking defence)
  res.setHeader("X-Frame-Options", "DENY");
  // Legacy XSS filter hint (modern browsers use CSP instead)
  res.setHeader("X-XSS-Protection", "1; mode=block");
  // Limit Referer header leakage
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (isFaceCapturePath(req.path)) {
    res.setHeader("Permissions-Policy", FACE_CAPTURE_PERMISSIONS_POLICY);
    res.setHeader("Content-Security-Policy", buildFaceCaptureCsp());
    // The capture link carries a single-use token in its fragment; never cache the page.
    res.setHeader("Cache-Control", "no-store");
  } else {
    // Restrict browser feature access
    // The microphone is allowed for this origin only, for asking Fin by voice on the web app. No other
    // origin (an embedded frame, a third-party script's frame) can use it.
    res.setHeader("Permissions-Policy", "geolocation=(), microphone=(self), camera=(), payment=()");
    // Content Security Policy
    res.setHeader("Content-Security-Policy", buildCsp());
  }
  // Force HTTPS for 2 years in production
  if (isProductionEnv) {
    res.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  }
  next();
}

// ── User Inactivity Session Expiry ────────────────────────────────────────────

/**
 * How long an authenticated session may sit unused before the server ends it.
 *
 * This was 7 days, justified in a comment by "app-lock handles security on the
 * frontend" — and the middleware below was never actually mounted, so there was
 * no server-side idle expiry at all. The app-lock it deferred to lives entirely
 * in `localStorage`/`sessionStorage`: clearing browser storage unlocks the UI, and
 * the session cookie stays valid throughout regardless, so any direct API call
 * still worked while the app appeared locked.
 *
 * 24 hours: a customer who opens the app daily never sees it, while a session
 * abandoned on a shared or lost device dies within a day instead of surviving a
 * week of rolling renewals. It is deliberately not minutes — that would log
 * people out mid-task for no security gain, given that the control which actually
 * protects money is the transaction-PIN gate on every debit (see pinGate.ts), not
 * session length.
 */
const USER_INACTIVITY_MS = 24 * 60 * 60 * 1000;

/**
 * The idle window for the native apps: 30 days, the absolute session lifetime.
 *
 * ## Why the phone gets a different answer from the browser
 *
 * 24 hours is right for a browser. The reasoning above — that the app lock it would
 * otherwise defer to "lives entirely in localStorage" — is specifically a statement
 * about the WEB client, and it is true: clearing browser storage unlocks that UI
 * while the cookie stays valid, so the lock is not a boundary and the session length
 * has to be one.
 *
 * On the native app none of that holds:
 *
 *   - the session cookie lives in the iOS Keychain / Android Keystore, not in a
 *     store any app or user can clear into an unlocked state;
 *   - the lock is enforced by the OPERATING SYSTEM. `AppLockGate` will not release
 *     without either a biometric the platform verifies or the account password, and
 *     the value that quick sign-in needs is itself stored with
 *     `requireAuthentication: true`, so the OS refuses to hand it over unauthenticated;
 *   - the session is bound to a device id, and a login from another device kills it.
 *
 * So on a handset the 24-hour window was not buying security, it was making the
 * customer retype their password every day for nothing — the complaint that this
 * change answers. What still protects money is unchanged and is not session length:
 * the transaction PIN on every debit (pinGate.ts) and the five-minute step-up below.
 *
 * 30 days rather than "never", because `ABSOLUTE_SESSION_LIFETIME_MS` caps every
 * session at 30 days regardless of activity. Matching it means the idle rule never
 * fires first on a device that is being used, and the absolute cap remains the one
 * boundary — a lost handset stops working within a month whatever it does.
 */
const DEVICE_BOUND_INACTIVITY_MS = 30 * 24 * 60 * 60 * 1000;

/** What kind of client a session belongs to. Decides the idle window, nothing else. */
export type SessionClientKind = "mobile" | "web";

/**
 * Read the client kind off a request.
 *
 * The native app sends `X-Pulse-Client: mobile-ios` / `mobile-android`. Anything
 * else — including a missing header, which is every browser and every app build
 * predating this — is treated as `web` and keeps the short window. Fails to the
 * stricter answer, which is the direction a default should fail in.
 */
export function clientKindFromHeaders(headers: Request["headers"]): SessionClientKind {
  const raw = headers["x-pulse-client"];
  const value = (Array.isArray(raw) ? raw[0] : raw) ?? "";
  return String(value).toLowerCase().startsWith("mobile") ? "mobile" : "web";
}

/** The idle window a session of this kind gets. */
export function idleWindowFor(kind: SessionClientKind): number {
  return kind === "mobile" ? DEVICE_BOUND_INACTIVITY_MS : USER_INACTIVITY_MS;
}

/**
 * A human label for the device a session was created from.
 *
 * ## Why the raw user-agent was not enough
 *
 * `active_sessions.device_info` stored `req.headers["user-agent"]` verbatim, and the
 * client labels it with a parser that looks for iPhone/Android/Windows and
 * Chrome/Safari/Firefox tokens. A React Native request sends **`okhttp/4.x`** on
 * Android and `PulsePay/… CFNetwork/… Darwin/…` on iOS — neither contains any token
 * that parser recognises, so every phone in "Where you're signed in" rendered as
 * **"Unknown device"**. On a screen whose entire purpose is "sign out anything you
 * do not recognise", labelling the customer's own phone unrecognisable makes the
 * feature unusable: there is nothing to compare against.
 *
 * The app already sends `X-Pulse-Client: mobile-ios | mobile-android` on every
 * request, and nothing was reading it for this. So when it is present we store a
 * label we can actually render, and fall back to the user-agent for browsers, where
 * the existing parser works fine.
 *
 * Only the platform is taken from the header — never a free-text model name. This
 * string is displayed back to the customer, and a client-supplied label would let a
 * stolen session name itself "iPhone 15 Pro" to blend into the list.
 */
export function describeSessionDevice(headers: Request["headers"]): string {
  const raw = headers["x-pulse-client"];
  const value = String((Array.isArray(raw) ? raw[0] : raw) ?? "").toLowerCase();

  if (value.startsWith("mobile")) {
    const platform = value.includes("ios")
      ? "iOS"
      : value.includes("android")
        ? "Android"
        : null;
    return platform ? `PulsePay app on ${platform}` : "PulsePay app";
  }

  const ua = headers["user-agent"];
  return String((Array.isArray(ua) ? ua[0] : ua) ?? "Unknown").slice(0, 255);
}

/**
 * Tracks a last-activity timestamp on every authenticated request and destroys
 * the session once it has been idle past its window, answering 401 with
 * code SESSION_IDLE_EXPIRED.
 *
 * Mount AFTER the session middleware and BEFORE route handlers.
 */
export function inactivityCheck(req: Request, res: Response, next: NextFunction): void {
  const sess = req.session as any;
  if (!sess?.userId) return next(); // Not authenticated — skip.

  const now = Date.now();
  const last = sess.lastUserActivity as number | undefined;

  /*
   * The client kind is recorded ONCE, on the session's first authenticated request,
   * and never re-read afterwards.
   *
   * That ordering is the point. A header is client-controlled, so if it were
   * consulted on every request anyone holding a stolen cookie could send
   * `X-Pulse-Client: mobile` and award themselves the longer window. Stamped once, it
   * is set by the real client's first call — `/api/auth/me`, immediately after login —
   * and is thereafter a property of the session that the holder cannot change.
   *
   * Worth being plain about the residual: this affects only how long an ABANDONED
   * session survives. It grants no capability. Whoever holds a live session already
   * has everything the session can do, and moving money still needs the transaction
   * PIN, which is never in the session.
   */
  if (sess.clientKind !== "mobile" && sess.clientKind !== "web") {
    sess.clientKind = clientKindFromHeaders(req.headers);
  }
  const idleWindow = idleWindowFor(sess.clientKind as SessionClientKind);

  if (last && now - last > idleWindow) {
    req.session.destroy(() => {
      // Both names: the customer session was renamed from connect.sid.
      res.clearCookie("pulse_user_session");
      res.clearCookie("connect.sid");
    });
    res.status(401).json({ message: "Session expired due to inactivity.", code: "SESSION_IDLE_EXPIRED" });
    return;
  }

  /*
   * Remember the PREVIOUS activity time before overwriting it.
   *
   * `requireRecentActivity` below needs to know how long the session had been idle
   * when this request arrived. Once `lastUserActivity` is stamped to now, that
   * information is gone — and a middleware that reads it after this point would
   * always see a zero-length gap, which is how an idle check ends up permanently
   * passing.
   */
  sess.previousActivityAt = last ?? now;
  sess.lastUserActivity = now;
  next();
}

/**
 * How long a session may be idle before a payment needs the PIN re-entered.
 *
 * Five minutes, the upper end of the range in the security brief.
 *
 * This is deliberately NOT the session lifetime. Destroying a session after five
 * minutes would sign customers out constantly — mid-form, mid-statement, every time
 * they answer a phone call — and the honest consequence of that is people leaving
 * the app open on their PIN screen and pasting their password into whatever prompt
 * appears. The brief asks that app access be re-authenticated after a few minutes of
 * inactivity, and the meaningful version of that is: browsing stays available, and
 * anything irreversible needs the PIN again.
 *
 * The client-side app lock (features/security/lockPolicy.ts) already blanks the UI on
 * the same principle. That lock is a privacy gate over an already-authenticated
 * session and its own module says so — it lives in browser storage and cannot bind an
 * API call. This is the server-side half, and it is the half that actually holds.
 */
export const STEP_UP_IDLE_MS = 5 * 60 * 1000;

/**
 * Require a recently-active session for money-out routes.
 *
 * Answers 401 `STEP_UP_REQUIRED` when the session has been idle longer than
 * STEP_UP_IDLE_MS, which the client turns into a PIN (or device biometric) prompt
 * before retrying. The session itself is left intact — the customer is still signed
 * in, they simply have to re-authorise this payment.
 *
 * Mount AFTER `inactivityCheck`, which is what maintains the timestamp this reads.
 */
export function requireRecentActivity(req: Request, res: Response, next: NextFunction): void {
  const sess = req.session as any;
  if (!sess?.userId) return next(); // Unauthenticated requests are somebody else's problem.

  const previous = sess.previousActivityAt as number | undefined;
  /*
   * A session with no recorded previous activity has just been created — the login
   * that made it IS the authentication, so it is as fresh as it gets.
   */
  if (previous === undefined) return next();

  const idleFor = Date.now() - previous;
  if (idleFor > STEP_UP_IDLE_MS) {
    /*
     * `stepUpVerifiedAt` is written by the PIN gate on a successful verification, so
     * a customer who has just entered their PIN is not asked for it twice by this
     * check and their retry succeeds.
     */
    const verifiedAt = sess.stepUpVerifiedAt as number | undefined;
    if (!verifiedAt || Date.now() - verifiedAt > STEP_UP_IDLE_MS) {
      res.status(401).json({
        code: "STEP_UP_REQUIRED",
        message: "For your security, confirm your PIN to continue after being away.",
        idleSeconds: Math.floor(idleFor / 1000),
      });
      return;
    }
  }
  next();
}

// ── 9PSB Webhook Basic Auth ───────────────────────────────────────────────────
//
// Per the 9PSB WAAS API doc (§9 "WEBHOOKS"): "This webhook should be protected
// only using BASIC AUTH i.e. username and password." The client (us) chooses
// the username/password and gives them to 9PSB; every inbound webhook request
// must then carry `Authorization: Basic base64(username:password)`.
//
// This is NOT an HMAC over the body — it's a static credential check — so
// verification is a constant-time comparison of the decoded username/password
// against our own configured values. Fails closed: if either credential is
// unset, every request is rejected (never silently accepted).
/**
 * Read live, not snapshotted at import.
 *
 * These were module-level constants, which meant a corrected credential did not take effect until
 * the process restarted. That is a trap with real cost: 9PSB deliveries were rejected
 * `rejected_bad_auth` for weeks, and an operator who fixes the variable and watches the next delivery
 * still fail has no way to know the process is comparing against the old value. Two `process.env`
 * reads per delivery cost nothing.
 *
 * The comparison itself is deliberately NOT relaxed — see `configuredCredentialWarning`.
 */
function psbWebhookUsername(): string {
  return process.env.PSB_WEBHOOK_USERNAME ?? "";
}

function psbWebhookPassword(): string {
  return process.env.PSB_WEBHOOK_PASSWORD ?? "";
}

/**
 * Whether our OWN configured credential carries surrounding whitespace.
 *
 * The likeliest way a correct-looking credential is rejected byte-exactly: a trailing newline or
 * space pasted into the dashboard. Reported rather than trimmed away, on purpose — trimming the
 * expected value would silently change what matches, and if the provider is configured with the same
 * stray character then trimming BREAKS a working handshake instead of fixing a broken one. The
 * operator is told, and decides.
 */
export function configuredCredentialWarning(): string | null {
  const user = psbWebhookUsername();
  const pass = psbWebhookPassword();
  const problems: string[] = [];
  if (user && user !== user.trim()) problems.push("PSB_WEBHOOK_USERNAME");
  if (pass && pass !== pass.trim()) problems.push("PSB_WEBHOOK_PASSWORD");
  if (problems.length === 0) return null;
  return (
    `${problems.join(" and ")} ${problems.length === 1 ? "has" : "have"} leading or trailing ` +
    `whitespace. The comparison is byte-exact, so every inbound 9PSB webhook will be rejected ` +
    `unless the provider is configured with exactly the same characters. This is the most common ` +
    `cause of a credential that looks correct and is refused.`
  );
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  // Buffers of different length can't be passed to timingSafeEqual, so pad the
  // shorter one — the length check itself already fails the comparison, this
  // just avoids a thrown RangeError leaking timing information via the catch.
  if (bufA.length !== bufB.length) {
    // Compare against a same-length dummy so the operation still takes
    // constant time relative to the (fixed) expected credential length.
    crypto.timingSafeEqual(bufA, Buffer.alloc(bufA.length));
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Why a 9PSB webhook Basic-auth check passed or failed — WITHOUT ever exposing a secret.
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
 *
 * Production showed every 9PSB inbound delivery in history — transfers and, by inference,
 * upgrades — rejected `rejected_bad_auth`, 12 of 12, none ever accepted. The credential IS
 * configured, so it is a MISMATCH, not an absence. But `verifyPsbWebhookBasicAuth` returned a
 * bare boolean, so the rejection recorded nothing about WHAT the caller presented — and with the
 * incoming `Authorization` header not stored anywhere, there was no way to tell a wrong password
 * from a wrong username from a wrong auth SCHEME. The single most useful thing for resolving the
 * handshake with 9PSB was therefore missing.
 *
 * This reports the distinguishing facts and nothing sensitive:
 *   · the presented USERNAME — the identifier both parties agree on, and the fastest way to see
 *     "they send X, we expect Y";
 *   · which half matched (`usernameMatched` / `passwordMatched`), as booleans;
 *   · the SCHEME they used, so `Bearer …` or a custom header is distinguishable from a wrong
 *     password;
 *   · LENGTHS of the expected and presented secrets, never their values.
 *
 * The password itself is never returned, logged, or compared outside `timingSafeStringEqual`.
 */
export type PsbWebhookAuthReason =
  | "OK"
  | "NOT_CONFIGURED"
  | "NO_HEADER"
  | "WRONG_SCHEME"
  | "MALFORMED_BASE64"
  | "NO_COLON"
  | "USERNAME_MISMATCH"
  | "PASSWORD_MISMATCH"
  | "USERNAME_AND_PASSWORD_MISMATCH";

export interface PsbWebhookAuthDiagnosis {
  ok: boolean;
  reason: PsbWebhookAuthReason;
  /** The scheme token the caller used, e.g. "Basic", "Bearer". Lower-cased. */
  presentedScheme?: string;
  /** The username the caller sent. Safe to surface — it is the shared identifier, not a secret. */
  presentedUsername?: string;
  usernameMatched?: boolean;
  passwordMatched?: boolean;
  expectedUsernameLength?: number;
  presentedUsernameLength?: number;
  expectedPasswordLength?: number;
  /** Length only — the presented password value is never captured. */
  presentedPasswordLength?: number;
  /** True when OUR OWN configured credential has surrounding whitespace. See `configuredCredentialWarning`. */
  configuredWhitespace?: boolean;
}

/**
 * The one-line, secret-free summary of an auth failure, for the audit trail.
 *
 * The reason previously existed only as a stdout line, so seventeen rejected deliveries left a
 * database trail that said "authentication failed" and nothing else — the fact most needed to settle
 * a handshake with the provider was the fact not kept. This goes into the security event.
 */
export function describePsbWebhookAuthFailure(authHeader: string | undefined): string {
  const d = diagnosePsbWebhookBasicAuth(authHeader);
  const parts = [
    `reason=${d.reason}`,
    `scheme=${d.presentedScheme ?? "none"}`,
    `presentedUsername=${JSON.stringify(d.presentedUsername ?? null)}`,
    `usernameMatched=${d.usernameMatched ?? "n/a"}`,
    `passwordMatched=${d.passwordMatched ?? "n/a"}`,
    `expectedUserLen=${d.expectedUsernameLength ?? "n/a"}`,
    `presentedUserLen=${d.presentedUsernameLength ?? "n/a"}`,
    `expectedPassLen=${d.expectedPasswordLength ?? "n/a"}`,
    `presentedPassLen=${d.presentedPasswordLength ?? "n/a"}`,
  ];
  if (d.configuredWhitespace) {
    parts.push("configuredCredentialHasWhitespace=true");
  }
  return parts.join(" ");
}

/**
 * Diagnose the `Authorization: Basic base64(username:password)` header 9PSB sends on every
 * inbound webhook. Returns the pass/fail plus the non-secret facts needed to reconcile a
 * mismatch. `verifyPsbWebhookBasicAuth` is the boolean wrapper the pipeline uses.
 */
export function diagnosePsbWebhookBasicAuth(
  authHeader: string | undefined,
): PsbWebhookAuthDiagnosis {
  const expectedUsername = psbWebhookUsername();
  const expectedPassword = psbWebhookPassword();
  if (!expectedUsername || !expectedPassword) {
    console.warn(
      "[9PSB Webhook] PSB_WEBHOOK_USERNAME/PSB_WEBHOOK_PASSWORD not configured — rejecting all requests.",
    );
    return { ok: false, reason: "NOT_CONFIGURED" };
  }
  if (!authHeader) return { ok: false, reason: "NO_HEADER" };

  const spaceAt = authHeader.indexOf(" ");
  const scheme = (spaceAt === -1 ? authHeader : authHeader.slice(0, spaceAt)).toLowerCase();
  if (scheme !== "basic" || spaceAt === -1) {
    return { ok: false, reason: "WRONG_SCHEME", presentedScheme: scheme };
  }

  let decoded: string;
  try {
    decoded = Buffer.from(authHeader.slice(spaceAt + 1).trim(), "base64").toString("utf8");
  } catch {
    return { ok: false, reason: "MALFORMED_BASE64", presentedScheme: scheme };
  }
  const sep = decoded.indexOf(":");
  if (sep === -1) return { ok: false, reason: "NO_COLON", presentedScheme: scheme };

  const user = decoded.slice(0, sep);
  const pass = decoded.slice(sep + 1);
  const usernameMatched = timingSafeStringEqual(user, expectedUsername);
  const passwordMatched = timingSafeStringEqual(pass, expectedPassword);

  const shared = {
    presentedScheme: scheme,
    presentedUsername: user,
    usernameMatched,
    passwordMatched,
    expectedUsernameLength: expectedUsername.length,
    presentedUsernameLength: user.length,
    expectedPasswordLength: expectedPassword.length,
    /* Surfaced so a rejection caused by our own stray whitespace is self-identifying. */
    configuredWhitespace: configuredCredentialWarning() !== null,
    presentedPasswordLength: pass.length,
  };

  if (usernameMatched && passwordMatched) return { ok: true, reason: "OK", ...shared };
  if (!usernameMatched && !passwordMatched) {
    return { ok: false, reason: "USERNAME_AND_PASSWORD_MISMATCH", ...shared };
  }
  return {
    ok: false,
    reason: usernameMatched ? "PASSWORD_MISMATCH" : "USERNAME_MISMATCH",
    ...shared,
  };
}

/**
 * Verify the `Authorization: Basic base64(username:password)` header 9PSB
 * sends on every inbound webhook notification (transfer / account-upgrade).
 */
export function verifyPsbWebhookBasicAuth(authHeader: string | undefined): boolean {
  return diagnosePsbWebhookBasicAuth(authHeader).ok;
}

// ══════════════════════════════════════════════════════════════════════════════
// ADMIN PORTAL SECURITY — Banking-Grade Protection
// ══════════════════════════════════════════════════════════════════════════════

/**
 * LAYER 1 — Strict admin login rate limiter.
 * Only 3 attempts per 15 minutes per IP. Much stricter than the general authLimiter.
 * After 3 attempts the IP is blocked for 15 min — bot scanning will stop immediately.
 */
export const adminAuthLimiter = rateLimit({
  store: sharedRateLimitStore("admin-auth"),
  windowMs: 15 * 60_000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true, // Only count FAILED attempts
  message: { message: "Admin portal: too many attempts. Access suspended for 15 minutes." },
});

/**
 * LAYER 2 — Admin OTP limiter, keyed on the TARGET ADMIN, not the source IP.
 *
 * This was 3 attempts per 10 minutes per IP, which is the wrong unit for this
 * control. The thing being guessed is a 6-digit code belonging to one specific
 * administrator, so the budget has to belong to that administrator too. Keyed by
 * IP, an attacker with N source addresses gets 3N attempts — and a NAT pool is
 * enough to demonstrate it: probing this platform from a sandbox produced separate
 * counters for 152.233.47.65 through .68 without any effort to distribute.
 *
 * The in-memory 5-attempt counter beside the stored OTP does not close the gap
 * either: it lives in one process's memory, so it is multiplied by the replica
 * count and reset by every deploy, and requesting a fresh OTP resets it outright.
 *
 * Keying on the subject makes 3 attempts per 10 minutes mean exactly that, no
 * matter how many addresses the attempts arrive from. The IP is retained as the
 * key only when no subject can be resolved, so an unauthenticated prober is still
 * bounded and cannot exhaust a real admin's budget on their behalf.
 */
export const adminOtpLimiter = rateLimit({
  store: sharedRateLimitStore("admin-otp"),
  windowMs: 10 * 60_000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req: Request): string => {
    /*
     * Prefer the account the request is about.
     *
     * Read from the session or the signed password-step challenge — never from an
     * unauthenticated `userId` in the body, which the caller controls and could
     * vary per request to mint a fresh budget each time.
     */
    const sessionUserId = (req as any).session?.userId;
    if (typeof sessionUserId === "string" && sessionUserId) return `subject:${sessionUserId}`;

    const header = (req.headers["x-admin-challenge"] as string | undefined)?.trim();
    const body = (req as any).body;
    const bodyToken = typeof body?.challengeToken === "string" ? body.challengeToken.trim() : undefined;
    const claim = verifyAdminChallengeToken(header || bodyToken);
    if (claim?.userId) return `subject:${claim.userId}`;

    /*
     * The IP fallback, normalised through `ipKeyGenerator`.
     *
     * ## Why the raw `req.ip` was a real gap, not a lint nit
     *
     * `express-rate-limit` was warning about this on every boot:
     *
     *   > Custom keyGenerator appears to use request IP without calling the
     *   > ipKeyGenerator helper function for IPv6 addresses. This could allow IPv6 users
     *   > to bypass limits.
     *
     * It is right, and the reason is specific to IPv6 rather than general hygiene. An IPv4
     * client has one address. An IPv6 client is routinely handed a whole `/64` prefix — 18
     * quintillion addresses — and can source a request from any of them. Keying on the full
     * address therefore gave one IPv6 prober an effectively unlimited number of separate
     * 3-attempts-per-10-minutes budgets against admin OTP codes.
     *
     * That is the exact attack this limiter was rewritten to close. The docblock above
     * describes discovering separate counters for 152.233.47.65 through .68 from a NAT pool
     * and concluding that per-IP keying was the wrong unit — and then the fallback path kept
     * per-IP keying anyway, in the one address family where it is worst.
     *
     * `ipKeyGenerator` collapses an IPv6 address to its /64 subnet and leaves IPv4 alone, so
     * the budget belongs to a network rather than to an address a client can trivially
     * change. It does not help against a genuine botnet — nothing keyed on origin does —
     * which is why the subject-keyed branches above are preferred whenever a subject can be
     * resolved. This is the floor for the case where none can.
     */
    return `ip:${ipKeyGenerator(req.ip ?? "unknown")}`;
  },
  message: { message: "Too many OTP attempts. Please wait 10 minutes." },
});

/*
 * LAYER 3 — REMOVED: adminPortalKeyGuard / ADMIN_PORTAL_KEY.
 *
 * It required an `X-Admin-Key` header on /admin and /api/admin/*, answering 404
 * without it — the honeypot idea, and a good one. It was imported in app.ts and
 * NEVER MOUNTED, which /api/diag/readiness reported in as many words:
 * "ADMIN_PORTAL_KEY is set but has NO effect — adminPortalKeyGuard is never mounted."
 *
 * The client shipped the header anyway, from `VITE_ADMIN_KEY`, baked into a public
 * JavaScript bundle. So the arrangement was: a secret anyone could read, checked by
 * nothing, while the readiness endpoint counted it as configured.
 *
 * The two controls that replace it both actually run:
 *   - `adminHostGuard` (admin-isolation.ts) — serves the admin surface only on
 *     ADMIN_HOST, and returns 404 for it everywhere else.
 *   - the `pulse_admin_session` cookie — required by every admin route, scoped to
 *     Path=/api/admin so no consumer route ever receives it.
 *
 * The 404-rather-than-403 reasoning this guard was written for now lives in
 * isAdminMiddleware, where it applies to every admin route.
 */

/**
 * LAYER 4 — Admin IP suspicious activity tracker.
 * If an IP hits the admin login with wrong credentials more than
 * ADMIN_BLOCK_THRESHOLD times in ADMIN_BLOCK_WINDOW_MS, it is blocked
 * from ALL admin routes until the window resets.
 * This is in-memory (fast) and resets on server restart — sufficient for
 * blocking bot scans that happen in real-time.
 */
const ADMIN_BLOCK_THRESHOLD = 5;
const ADMIN_BLOCK_WINDOW_MS = 30 * 60_000; // 30 minutes

interface AdminAttempt {
  count: number;
  firstAttempt: number;
  blocked: boolean;
}

const adminAttemptMap = new Map<string, AdminAttempt>();

/**
 * Ceiling on tracked source addresses.
 *
 * This map is keyed by IP — the one piece of request state an attacker chooses freely. It
 * grew without bound and was only ever pruned on a subsequent request from the SAME
 * address, so a spray of failed admin logins from rotating addresses added an entry each
 * and never removed any. That turns a brute-force control into a memory-exhaustion
 * vector: the defence itself becomes the denial of service.
 *
 * Sized generously — a real deployment sees a handful of admin addresses, so reaching
 * this at all means something abnormal is happening.
 */
const ADMIN_ATTEMPT_MAX_KEYS = 10_000;

/**
 * Drop entries whose window has expired, oldest first.
 *
 * Called only when the map is at its cap, so the normal path stays O(1). Expired entries
 * go first because they carry no information — an address outside the block window is
 * indistinguishable from one never seen. Only if every entry is still live does it evict
 * the oldest, and losing the oldest live entry is the mildest possible failure: that
 * address gets a fresh attempt budget, which is what it would have got a few minutes
 * later anyway.
 */
function pruneAdminAttempts(now: number): void {
  for (const [ip, record] of adminAttemptMap) {
    if (now - record.firstAttempt > ADMIN_BLOCK_WINDOW_MS) adminAttemptMap.delete(ip);
  }
  if (adminAttemptMap.size < ADMIN_ATTEMPT_MAX_KEYS) return;
  // Map preserves insertion order, so the first key is the oldest.
  const oldest = adminAttemptMap.keys().next().value;
  if (oldest !== undefined) adminAttemptMap.delete(oldest);
}

export function recordAdminFailedAttempt(ip: string): void {
  const now = Date.now();
  const existing = adminAttemptMap.get(ip);
  if (!existing || now - existing.firstAttempt > ADMIN_BLOCK_WINDOW_MS) {
    // Bound checked only when inserting a NEW key — an address already being tracked
    // cannot grow the map.
    if (!existing && adminAttemptMap.size >= ADMIN_ATTEMPT_MAX_KEYS) pruneAdminAttempts(now);
    adminAttemptMap.set(ip, { count: 1, firstAttempt: now, blocked: false });
    return;
  }
  existing.count += 1;
  if (existing.count >= ADMIN_BLOCK_THRESHOLD) {
    existing.blocked = true;
    console.warn(`[Admin Security] IP ${ip} BLOCKED after ${existing.count} failed admin attempts`);
  }
}

export function adminIpBlockCheck(req: Request, res: Response, next: NextFunction): void {
  /*
   * `req.ip`, not the left-most X-Forwarded-For entry.
   *
   * This block is keyed by address, and the key used to come from a header the caller
   * writes — the proxy appends to X-Forwarded-For rather than replacing it, so the
   * first element is attacker-chosen. An attacker could therefore present a new key on
   * every attempt and never accumulate a count, while a legitimate admin behind a
   * proxy that forwards someone else's value could be blocked for a stranger's
   * failures. `req.ip` respects the `trust proxy` depth set in app.ts.
   */
  const ip = req.ip ?? "unknown";
  const record = adminAttemptMap.get(ip);
  if (!record) return next();
  const now = Date.now();
  // Auto-expire after window
  if (now - record.firstAttempt > ADMIN_BLOCK_WINDOW_MS) {
    adminAttemptMap.delete(ip);
    return next();
  }
  if (record.blocked) {
    // Still return 404 — not 403
    res.status(404).json({ message: "Not found" });
    return;
  }
  next();
}
