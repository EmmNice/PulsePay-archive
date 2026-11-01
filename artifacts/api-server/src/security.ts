/**
 * PulsePay security layer: rate limiting, webhook IP allowlist and HTTP security headers.
 */

import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { isProduction as isProductionEnv } from "./env";
import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";
import { sharedRateLimitStore } from "./rateLimitStore.js";
import { verifyAdminChallengeToken } from "./admin-token.js";


/**
 * Is this an inbound provider webhook? Keeps provider deliveries out of the customer rate budget.
 *
 * Reads `originalUrl`, not `path`: under `app.use("/api/", …)` Express rewrites `req.path` relative
 * to the mount point, so it would never match. The query string is stripped because 9PSB's
 * upgrade URL carries `?event=account-upgrade`.
 */
function isInboundWebhookPath(req: Request): boolean {
  const target = String((req as any).originalUrl ?? req.url ?? "");
  const pathOnly = target.split("?")[0] ?? "";
  return pathOnly.startsWith("/api/webhooks/");
}

/**
 * General API guard: 120 requests per minute per IP.
 *
 * Inbound webhooks are exempt. 9PSB delivers from at most three IPs and retries each event up to
 * ten times (WaaS v3.1 §9), so a burst would hit 429 and look to them like an outage, with
 * nothing in our logs. Webhooks get their own limit in `webhookLimiter`, plus Basic auth, an
 * optional IP allowlist and an idempotency mutex.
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
 * Inbound provider webhook guard: 600 requests per minute per IP.
 *
 * Only stops an unbounded flood; every rejected request is a real money or KYC notification we
 * would have to chase. 600 clears a batch of approvals each retried ten times. Uses its own store
 * bucket so webhook and customer volume can be read apart.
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
 * Financial endpoint guard: 10 requests per minute per authenticated user.
 * Applies to airtime, data, cable, electricity and all transfers.
 */
export const financialLimiter = rateLimit({
  store: sharedRateLimitStore("financial"),
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  // Financial routes are always behind isAuthenticated, so userId is set. Avoiding req.ip
  // sidesteps express-rate-limit's ERR_ERL_KEY_GEN_IPV6 warning.
  keyGenerator: (req: any) =>
    req.session?.userId ?? req.localUser?.id ?? "unauthenticated",
  message: {
    message: "Too many financial requests. Please wait a minute before trying again.",
  },
});

/**
 * PIN-verification guard: 30 checks per 5 minutes per user, in its own bucket.
 *
 * Separate from `financialLimiter` because the card-section PIN gate calls verify on every entry
 * to the Cards tab, and view traffic must not use up the money-route budget. PIN guessing is
 * controlled by `verifyTransferPin`'s attempt counter (24-hour lock after four wrong entries);
 * this limit only stops automated hammering.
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

/** Auth endpoint guard: 10 attempts per 15 minutes per IP. */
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

/**
 * Account-resolution guard: 20 lookups per 5 minutes per authenticated user.
 *
 * Applies to `/api/users/by-account` and `/api/transfers/resolve-account`, which return the
 * holder's name for an account number, so they must not allow bulk name scraping. Keyed per user,
 * not per IP, so a scrape cannot be spread across NAT'd customers to reset the window.
 */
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

// Webhook source-IP allowlist (generic, opt-in).
//
// Flutterwave is authenticated by the `verif-hash` header (FLW_SECRET_HASH) and has no stable
// egress range. 9PSB whitelists our egress IP on their side, which is a deployment concern.
// This helper is for a provider that publishes fixed IPs, and is a no-op unless both are set:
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
  // Fail closed: the flag without a list is a 503, so a misconfiguration cannot silently disable
  // the control. Inbound credits are not lost because 9PSB and Flutterwave retry on 5xx.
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
   * Use Express's resolved client IP, not the raw header. The left-most `X-Forwarded-For` entry
   * is client-controlled; `req.ip` honours the `trust proxy` depth set in app.ts.
   */
  const clientIp = req.ip ?? "";
  if (!allowed.has(clientIp)) {
    console.warn(`[Webhook] IP not in allowlist — blocked: ${clientIp}`);
    res.status(403).json({ message: "Forbidden" });
    return;
  }
  next();
}

/** OTP / verification code guard: 5 requests per 10 minutes per IP. */
export const otpLimiter = rateLimit({
  store: sharedRateLimitStore("otp"),
  windowMs: 10 * 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many OTP requests. Please wait 10 minutes before trying again." },
});

/**
 * Public complaint guard: 5 submissions per hour per IP.
 *
 * `POST /api/support/contact` is unauthenticated so visitors who cannot log in can reach a human.
 * Each call creates a ticket and sends mail to the support inbox, which also receives security
 * alerts, so it must not be floodable.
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
 * Authenticated support chat guard: 20 messages per minute per IP.
 *
 * Each call triggers an OpenAI request and may create a ticket and escalation, so this caps AI
 * cost and ticket spam while staying generous for real conversation.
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
 * Statement verification guard: 30 lookups per 10 minutes per IP.
 *
 * `GET /api/statements/verify/:reference` is unauthenticated because landlords and employers
 * check statements without an account. The reference is 16 CSPRNG characters, but an endpoint
 * that returns a balance should still not be enumerable.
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
 * Browser crash-report guard: 20 reports per 5 minutes per IP.
 *
 * `POST /api/client-error` is unauthenticated because the error boundary wraps sign-in. The limit
 * allows a short render loop but stops a shell loop filling the event table. The client ignores
 * the response body (see clientErrors.ts).
 */
export const clientErrorLimiter = rateLimit({
  store: sharedRateLimitStore("client-error"),
  windowMs: 5 * 60_000,
  max: 20,
  standardHeaders: false,
  legacyHeaders: false,
});

/** Registration guard: 5 new accounts per hour per IP. */
export const registrationLimiter = rateLimit({
  store: sharedRateLimitStore("registration"),
  windowMs: 60 * 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many accounts created from this IP. Please try again later." },
});


/**
 * Content-Security-Policy. Development allows 'unsafe-inline' and 'unsafe-eval' for Vite HMR;
 * production omits them.
 */
/**
 * The face-capture page, the only page that runs a third-party biometric SDK.
 *
 * Only this path widens the policy, and only to Smile ID's origins: the SDK script comes from
 * cdn.usesmileid.com and its capture iframe needs the camera. Every other page keeps `camera=()`.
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
   * Use `isProductionEnv`, not a raw NODE_ENV comparison. The deployment has run with
   * NODE_ENV="production " (trailing space), which would otherwise select the development
   * CSP with 'unsafe-inline' and 'unsafe-eval'.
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
 * Applies standard defensive HTTP headers to every response. Mount before all routes.
 */
export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Clickjacking defence.
  res.setHeader("X-Frame-Options", "DENY");
  // Legacy XSS filter hint; modern browsers use CSP.
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (isFaceCapturePath(req.path)) {
    res.setHeader("Permissions-Policy", FACE_CAPTURE_PERMISSIONS_POLICY);
    res.setHeader("Content-Security-Policy", buildFaceCaptureCsp());
    // The capture link carries a single-use token in its fragment; never cache the page.
    res.setHeader("Cache-Control", "no-store");
  } else {
    // The microphone is allowed for this origin only, for asking Fin by voice on the web app.
    res.setHeader("Permissions-Policy", "geolocation=(), microphone=(self), camera=(), payment=()");
    res.setHeader("Content-Security-Policy", buildCsp());
  }
  // HSTS for 2 years in production.
  if (isProductionEnv) {
    res.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  }
  next();
}


/**
 * How long an authenticated web session may sit unused before the server ends it.
 *
 * The web app lock lives in browser storage and cannot protect the session cookie, so the server
 * enforces idle expiry. 24 hours avoids daily logouts while killing sessions abandoned on shared
 * devices. Money is protected by the transaction-PIN gate on every debit (see pinGate.ts).
 */
const USER_INACTIVITY_MS = 24 * 60 * 60 * 1000;

/**
 * The idle window for the native apps: 30 days, the absolute session lifetime.
 *
 * On a handset the cookie is in the Keychain/Keystore, `AppLockGate` is enforced by the OS
 * (biometric or password, with `requireAuthentication: true`), and the session is bound to a
 * device id, so a short idle window adds no security. Matching `ABSOLUTE_SESSION_LIFETIME_MS`
 * keeps the absolute cap as the one boundary. Debits still need the PIN and the step-up below.
 */
const DEVICE_BOUND_INACTIVITY_MS = 30 * 24 * 60 * 60 * 1000;

/** What kind of client a session belongs to. Decides the idle window, nothing else. */
export type SessionClientKind = "mobile" | "web";

/**
 * Read the client kind off a request.
 *
 * The native app sends `X-Pulse-Client: mobile-ios` / `mobile-android`. Anything else, including
 * a missing header, is treated as `web` and gets the stricter window.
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
 * React Native sends user-agents like `okhttp/4.x` that the client parser cannot label, so when
 * `X-Pulse-Client` is present we store the platform from it. Only the platform is used, never a
 * free-text model name, so a stolen session cannot disguise itself in "Where you're signed in".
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
 * Destroys the session once it has been idle past its window, answering 401
 * SESSION_IDLE_EXPIRED. Mount after the session middleware and before route handlers.
 */
export function inactivityCheck(req: Request, res: Response, next: NextFunction): void {
  const sess = req.session as any;
  if (!sess?.userId) return next();

  const now = Date.now();
  const last = sess.lastUserActivity as number | undefined;

  /*
   * The client kind is recorded once, on the session's first authenticated request, and never
   * re-read. The header is client-controlled, so re-reading it would let a stolen cookie claim
   * the longer window. It only affects how long an abandoned session survives; debits still need
   * the PIN, which is never in the session.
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
   * Keep the previous activity time before overwriting it; `requireRecentActivity` needs the idle
   * gap, which would always read as zero after the stamp.
   */
  sess.previousActivityAt = last ?? now;
  sess.lastUserActivity = now;
  next();
}

/**
 * How long a session may be idle before a payment needs the PIN re-entered: five minutes.
 *
 * This is not the session lifetime. Browsing stays available and anything irreversible needs
 * the PIN again. The client app lock (features/security/lockPolicy.ts) is only a privacy gate in
 * browser storage; this is the server-side control.
 */
export const STEP_UP_IDLE_MS = 5 * 60 * 1000;

/**
 * Require a recently-active session for money-out routes.
 *
 * Answers 401 `STEP_UP_REQUIRED` when idle longer than STEP_UP_IDLE_MS; the client prompts for
 * the PIN or biometric and retries. The session stays intact. Mount after `inactivityCheck`.
 */
export function requireRecentActivity(req: Request, res: Response, next: NextFunction): void {
  const sess = req.session as any;
  if (!sess?.userId) return next();

  const previous = sess.previousActivityAt as number | undefined;
  /* No previous activity means the session was just created by a login, so it is fresh. */
  if (previous === undefined) return next();

  const idleFor = Date.now() - previous;
  if (idleFor > STEP_UP_IDLE_MS) {
    /* `stepUpVerifiedAt` is written by the PIN gate, so a customer is not asked twice. */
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

// 9PSB webhook Basic auth.
//
// The 9PSB WAAS doc (§9 "WEBHOOKS") requires Basic auth with a username and password we choose.
// It is a static credential, not an HMAC over the body, so we compare in constant time. Fails
// closed if either credential is unset.
/**
 * Read live rather than at import, so a corrected credential takes effect without a restart.
 * The comparison is not relaxed; see `configuredCredentialWarning`.
 */
function psbWebhookUsername(): string {
  return process.env.PSB_WEBHOOK_USERNAME ?? "";
}

function psbWebhookPassword(): string {
  return process.env.PSB_WEBHOOK_PASSWORD ?? "";
}

/**
 * Whether our own configured credential has surrounding whitespace.
 *
 * Reported rather than trimmed: if 9PSB is configured with the same stray character, trimming
 * would break a working handshake.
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
  // timingSafeEqual throws on different lengths, so compare against a same-length dummy instead
  // of letting a RangeError leak timing; the length check already fails the comparison.
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, Buffer.alloc(bufA.length));
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Why a 9PSB webhook Basic-auth check passed or failed, without exposing a secret.
 *
 * Reports the presented username and scheme, which half matched, and the lengths of the expected
 * and presented secrets, so a wrong password, username or scheme can be told apart. The password
 * is never returned, logged, or compared outside `timingSafeStringEqual`.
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
  /** The scheme token the caller used, such as "Basic" or "Bearer". Lower-cased. */
  presentedScheme?: string;
  /** The username the caller sent. Not a secret; it is the shared identifier. */
  presentedUsername?: string;
  usernameMatched?: boolean;
  passwordMatched?: boolean;
  expectedUsernameLength?: number;
  presentedUsernameLength?: number;
  expectedPasswordLength?: number;
  /** Length only; the presented password value is never captured. */
  presentedPasswordLength?: number;
  /** True when our own configured credential has surrounding whitespace. See `configuredCredentialWarning`. */
  configuredWhitespace?: boolean;
}

/**
 * The one-line, secret-free summary of an auth failure, stored in the security event so the
 * audit trail records why a delivery was rejected.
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
 * Verify the Basic auth header 9PSB sends on every inbound webhook (transfer / account-upgrade).
 */
export function verifyPsbWebhookBasicAuth(authHeader: string | undefined): boolean {
  return diagnosePsbWebhookBasicAuth(authHeader).ok;
}

// Admin portal security.

/**
 * Admin login rate limiter: 3 attempts per 15 minutes per IP, stricter than `authLimiter`.
 */
export const adminAuthLimiter = rateLimit({
  store: sharedRateLimitStore("admin-auth"),
  windowMs: 15 * 60_000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true, // Only failed attempts count.
  message: { message: "Admin portal: too many attempts. Access suspended for 15 minutes." },
});

/**
 * Admin OTP limiter: 3 attempts per 10 minutes, keyed on the target admin rather than the IP.
 *
 * The code being guessed belongs to one admin, so per-IP keying gives an attacker with N
 * addresses 3N attempts. The in-memory 5-attempt counter beside the stored OTP is per process
 * and resets on deploy or a fresh OTP. The IP is used only when no subject can be resolved.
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
     * Prefer the account the request is about, from the session or the signed password-step
     * challenge. Never use a body `userId`, which the caller could vary to get a fresh budget.
     */
    const sessionUserId = (req as any).session?.userId;
    if (typeof sessionUserId === "string" && sessionUserId) return `subject:${sessionUserId}`;

    const header = (req.headers["x-admin-challenge"] as string | undefined)?.trim();
    const body = (req as any).body;
    const bodyToken = typeof body?.challengeToken === "string" ? body.challengeToken.trim() : undefined;
    const claim = verifyAdminChallengeToken(header || bodyToken);
    if (claim?.userId) return `subject:${claim.userId}`;

    /*
     * IP fallback, normalised through `ipKeyGenerator`. An IPv6 client can source requests from
     * a whole /64, so keying on the full address gives unlimited budgets; `ipKeyGenerator`
     * collapses IPv6 to its /64 and leaves IPv4 alone.
     */
    return `ip:${ipKeyGenerator(req.ip ?? "unknown")}`;
  },
  message: { message: "Too many OTP attempts. Please wait 10 minutes." },
});

/*
 * Admin access is restricted by `adminHostGuard` (admin-isolation.ts), which serves the admin
 * surface only on ADMIN_HOST, and by the `pulse_admin_session` cookie scoped to Path=/api/admin.
 * The 404-rather-than-403 rule lives in isAdminMiddleware.
 */

/**
 * Admin IP suspicious activity tracker. An IP with more than ADMIN_BLOCK_THRESHOLD failed admin
 * logins in ADMIN_BLOCK_WINDOW_MS is blocked from all admin routes until the window resets.
 * In-memory, so it resets on restart.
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
 * Ceiling on tracked source addresses. The map is keyed by attacker-chosen IPs, so without a cap
 * a spray from rotating addresses would exhaust memory. A real deployment sees only a handful.
 */
const ADMIN_ATTEMPT_MAX_KEYS = 10_000;

/**
 * Drop expired entries, then the oldest live one if still at the cap. Called only at the cap, so
 * the normal path stays O(1). Evicting a live entry only gives that address a fresh budget.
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
    // Only a new key can grow the map, so the bound is checked on insert.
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
   * Key on `req.ip`, not the left-most X-Forwarded-For entry, which the caller controls.
   * `req.ip` respects the `trust proxy` depth set in app.ts.
   */
  const ip = req.ip ?? "unknown";
  const record = adminAttemptMap.get(ip);
  if (!record) return next();
  const now = Date.now();
  if (now - record.firstAttempt > ADMIN_BLOCK_WINDOW_MS) {
    adminAttemptMap.delete(ip);
    return next();
  }
  if (record.blocked) {
    // 404, not 403, so the admin surface is not confirmed.
    res.status(404).json({ message: "Not found" });
    return;
  }
  next();
}
