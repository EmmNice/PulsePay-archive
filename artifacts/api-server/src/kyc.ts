/**
 * KYC Infrastructure Module
 *
 * Provides:
 *  - enforceKycLimits — pre-flight tier/limit middleware (limits live in ./limits)
 *  - encryptPii / decryptPii — AES-256-GCM encryption for BVN and NIN at rest
 *  - enforceKycLimits — Express middleware applied to all outbound payment routes
 *  - generateDocToken / verifyDocToken — 60-second HMAC-signed doc access tokens
 *  - kycUpload — multer instance (memory) for proof-of-address file uploads
 *
 * Where the bytes go is NOT this module's business: uploads are handed to
 * src/storage, which writes them to S3 in production and to local disk in
 * development.
 */

import crypto from "crypto";
import path from "path";
import multer from "multer";
import { db } from "./db";
import { wallets } from "@workspace/db";
import { users } from "@workspace/db";
import { eq } from "drizzle-orm";
import { isProduction } from "./env";
import {
  CBN_REACTIVATION_DAILY_LIMIT,
  effectiveTierLimits,
  evaluateSpend,
  measureVelocity,
  normalizeTier,
  premiumVipGrantFrom,
  rolling1hStart,
  rolling24hStart,
  sumDailySpend,
  type KycTier,
} from "./limits";
import { logSecurityEvent } from "./securityTelemetry";

// ── KYC Tier Configuration ────────────────────────────────────────────────────
// The tier table lives in ./limits, which is the single source of truth for
// every limit in the system. This file used to declare its own `KYC_TIERS` copy
// that had drifted from the spec (Tier 2 daily 200_000 instead of 100_000, Tier
// 3 balance cap Number.MAX_SAFE_INTEGER instead of 5_000_000) and it was one of
// five independent declarations of the same numbers.
//
// Deliberately not re-exported as a compatibility alias: nothing imports it any
// more, and leaving a second name for the tier table is how the drift started.
export type { KycTier };

// ── PII Encryption (AES-256-GCM) ─────────────────────────────────────────────
// BVN, NIN and date of birth must NEVER be logged in plain text or stored
// unencrypted.
//
// The implementation moved to ./piiCrypto, which has no dependencies beyond
// node:crypto — this module pulls in the database pool, the limits table and
// multer, and `safeUser.ts` (a deliberately import-free pure module) needs to
// decrypt a date of birth on the response path without inheriting all of that.
//
// Re-exported here rather than relocated at the call sites: roughly twenty
// modules and several tests import `encryptPii`/`decryptPii` from "../kyc" and
// some of them mock that specifier, so moving the import path would be a large
// diff whose only effect is churn.
export {
  assertKycEncryptionConfigured,
  encryptPii,
  decryptPii,
  looksLikePiiCiphertext,
} from "./piiCrypto.js";

// ── enforceKycLimits Middleware ───────────────────────────────────────────────
// Applied to every outbound payment and transfer route.
//
// Enforces, in order:
//   1. the mandatory Tier 1 identity gate (no money leaves an unverified wallet)
//   2. the per-transaction ceiling for the user's tier
//   3. the rolling-24h daily ceiling for the user's tier
//
// The limit numbers and the decision itself come from ./limits, so this
// middleware and the authoritative in-transaction re-check
// (`assertSpendWithinLimits`) can never disagree.
//
// IMPORTANT — this is a fast-fail pre-flight check, NOT the enforcement point.
// It reads committed state and returns a helpful error before any provider work
// begins, but it commits nothing, so N concurrent requests can all pass it. The
// binding check runs inside the debit transaction under a per-user advisory
// lock. Do not treat this middleware as sufficient on its own.
//
// Fails CLOSED on internal error — a limit-check failure must never allow an
// unbounded transfer to pass through.
export { CBN_REACTIVATION_DAILY_LIMIT };

export const enforceKycLimits = async (req: any, res: any, next: any): Promise<void> => {
  try {
    // Local email/password users carry their id on req.localUser; OIDC users on req.user.claims.
    // Missing this previously meant the daily limit was bypassed for ALL local-auth users.
    const userId: string = req.localUser?.id ?? req.user?.claims?.sub ?? req.user?.id ?? "";
    if (!userId) return next();

    const [userRow] = await db
      .select({
        kycTier: users.kycTier,
        /*
         * The internal tier, so the pre-flight is measured against the same tier the binding check
         * will use. Reading it in only one of the two is the failure that matters, and it is worse in
         * this direction than the grant was: a pre-flight still on the provider tier would tell a
         * downgraded customer a payment was fine and let them enter a PIN before the lock refused it.
         */
        effectiveTier: users.effectiveTier,
        bvnVerified: users.bvnVerified,
        accountType: users.accountType,
        reactivationLimitUntil: users.reactivationLimitUntil,
        accountLockedUntil: users.accountLockedUntil,
        isManuallyLocked: users.isManuallyLocked,
        transferHoldUntil: users.transferHoldUntil,
        transferHoldReason: users.transferHoldReason,
        pndRestrictedAt: users.pndRestrictedAt,
        /*
         * The Premium VIP grant, so the pre-flight agrees with the binding check in
         * `assertSpendWithinLimits`, which reads the same three columns under the
         * advisory lock. Supplying it in only one of the two places is the failure that
         * matters: the customer is told their upgrade is live and every large payment is
         * still refused.
         */
        premiumVipDailyNgn: users.premiumVipDailyNgn,
        premiumVipPerTxnNgn: users.premiumVipPerTxnNgn,
        premiumVipBalanceUncapped: users.premiumVipBalanceUncapped,
      })
      .from(users)
      .where(eq(users.id, userId));

    // ── MANDATORY KYC GATE (non-bypassable) ──────────────────────────────────
    // No money may leave a wallet until the user has completed Tier 1 (BVN)
    // identity verification. Runs on EVERY outbound money route, before the
    // amount is even parsed, so it cannot be sidestepped.
    const isVerified = (userRow?.kycTier ?? 0) >= 1 || userRow?.bvnVerified === true;
    if (!isVerified) {
      res.status(403).json({
        code: "KYC_REQUIRED",
        requiredTier: 1,
        message: "Verify your identity with your BVN to start transacting. It only takes a minute.",
      });
      return;
    }

    /*
     * Categorical restrictions are checked BEFORE the amount is parsed.
     *
     * A PIN restriction and a cool-off hold refuse the request whatever the
     * amount, so they must not sit behind the `amount <= 0 → next()` escape below.
     * That early return exists because some routes have a server-resolved price
     * and no client amount — and a route like that must still honour a hold.
     */
    const restriction = evaluateSpend({
      tier: normalizeTier(userRow?.kycTier),
      effectiveTier: userRow?.effectiveTier ?? null,
      accountType: userRow?.accountType ?? null,
      // Zero amount: exercises only the categorical branches, never a ceiling.
      amount: 0,
      spent: 0,
      transfersRestrictedUntil: userRow?.accountLockedUntil ?? null,
      isManuallyLocked: userRow?.isManuallyLocked ?? null,
      transferHoldUntil: userRow?.transferHoldUntil ?? null,
      transferHoldReason: userRow?.transferHoldReason ?? null,
      pndRestrictedAt: userRow?.pndRestrictedAt ?? null,
    });
    if (restriction) {
      /*
       * Logged under an event type that matches the restriction.
       *
       * The previous branch was a binary — TRANSFER_HOLD_ACTIVE or else
       * `velocity_limit_enforced` — so a PIN restriction and now a compliance PND would
       * both be filed as velocity caps. A restriction recorded under the wrong event type
       * is one nobody finds when they search for it.
       */
      const eventType =
        restriction.code === "TRANSFER_HOLD_ACTIVE"
          ? "transfer_hold_enforced"
          : restriction.code === "ACCOUNT_PND"
            ? "pnd_enforced"
            : "velocity_limit_enforced";
      await logSecurityEvent(eventType, {
        userId,
        details: `${restriction.code} refused a money-out request`,
        endpoint: req.originalUrl,
      }).catch(() => {});
      res.status(403).json({
        code: restriction.code,
        message: restriction.message,
        ...(restriction.retryAt ? { retryAt: restriction.retryAt.toISOString() } : {}),
      });
      return;
    }

    const amount = parseFloat(req.body?.amount ?? req.body?.amountNgn);
    if (!isFinite(amount) || amount <= 0) return next();

    const [walletRow] = await db
      .select({ id: wallets.id })
      .from(wallets)
      .where(eq(wallets.userId, userId));

    if (!walletRow) return next();

    // Rolling-24h spend. `sumDailySpend` excludes the `transfer_in` leg of an
    // internal transfer: both legs are written with fromWalletId = sender, so
    // the old `fromWalletId`-only sum charged every P2P transfer twice to the
    // sender and never once to the recipient.
    const spent = await sumDailySpend(db, walletRow.id);
    // Velocity uses the same scope as spend, over two windows.
    const hourly = await measureVelocity(db, walletRow.id, rolling1hStart());
    const daily = await measureVelocity(db, walletRow.id, rolling24hStart());
    const configured = await effectiveTierLimits(db);

    const rejection = evaluateSpend({
      tier: normalizeTier(userRow?.kycTier),
      effectiveTier: userRow?.effectiveTier ?? null,
      accountType: userRow?.accountType ?? null,
      amount,
      spent,
      reactivationLimitUntil: userRow?.reactivationLimitUntil ?? null,
      premiumVip: userRow ? premiumVipGrantFrom(userRow) : null,
      hourly,
      dailyCount: daily.count,
      // Operator-configured ceilings. The pre-flight and the binding in-transaction
      // check must consult the same configuration, or a customer is told one limit and
      // held to another.
      configured,
    });

    if (rejection) {
      if (rejection.code.startsWith("VELOCITY_")) {
        await logSecurityEvent("velocity_limit_enforced", {
          userId,
          details: `${rejection.code}: ${hourly.count} payments/₦${hourly.amount} in the last hour`,
          endpoint: req.originalUrl,
        }).catch(() => {});
      }
      res.status(400).json({
        code: rejection.code,
        limit: rejection.limit,
        ...(rejection.remaining !== undefined ? { remaining: rejection.remaining } : {}),
        message: rejection.message,
      });
      return;
    }

    next();
  } catch (err: any) {
    // Fail CLOSED: if the limit cannot be verified, do not let the money move.
    console.error("[enforceKycLimits] Error (fail-closed):", err?.message);
    res.status(503).json({
      code: "LIMIT_CHECK_UNAVAILABLE",
      message: "We couldn't verify your transaction limit right now. Please try again in a moment.",
    });
  }
};

// ── Standalone mandatory-KYC gate ────────────────────────────────────────────
// Same verified predicate as enforceKycLimits, but WITHOUT the daily-limit
// counting. Use on wallet-outflow routes that shouldn't count toward the
// transfer daily limit (e.g. locking your own funds in the Vault, creating a
// subscription). Blocks any money movement until Tier 1 (BVN) verification.
export const requireKycVerified = async (req: any, res: any, next: any): Promise<void> => {
  try {
    const userId: string = req.localUser?.id ?? req.user?.claims?.sub ?? req.user?.id ?? "";
    if (!userId) return next();
    const [userRow] = await db
      .select({ kycTier: users.kycTier, bvnVerified: users.bvnVerified })
      .from(users)
      .where(eq(users.id, userId));
    const isVerified = (userRow?.kycTier ?? 0) >= 1 || userRow?.bvnVerified === true;
    if (!isVerified) {
      res.status(403).json({
        code: "KYC_REQUIRED",
        requiredTier: 1,
        message: "Verify your identity with your BVN to start transacting. It only takes a minute.",
      });
      return;
    }
    next();
  } catch (err: any) {
    console.error("[requireKycVerified] Error (fail-closed):", err?.message);
    res.status(503).json({
      code: "KYC_CHECK_UNAVAILABLE",
      message: "We couldn't verify your account status right now. Please try again in a moment.",
    });
  }
};

// ── Signed Document Access Tokens (60-second expiry) ─────────────────────────
// Equivalent to Supabase signed URLs implemented server-side.
// The admin calls a protected endpoint to generate a token, then uses the token
// URL to stream the file to the browser (e.g. in an <img> or <iframe>).
// The token is HMAC-SHA256 signed with SESSION_SECRET and expires in 60 seconds.
const DOC_TOKEN_TTL = 60;

/**
 * Signing key for document tokens.
 *
 * This used to fall back to the literal "dev_session_secret" when SESSION_SECRET
 * was unset. Since the token IS the authorisation for the document stream, a
 * predictable key means anyone can mint a valid token for any file in the KYC
 * upload directory — an unauthenticated read of customers' identity documents.
 */
function docTokenSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (secret && secret.length >= 16) return secret;
  if (isProduction) {
    throw new Error(
      "SESSION_SECRET is not set (or is too short) — refusing to sign or verify " +
        "KYC document tokens with a predictable key.",
    );
  }
  return "dev_session_secret";
}

export function generateDocToken(userId: string, docPath: string): string {
  const expiry = Math.floor(Date.now() / 1000) + DOC_TOKEN_TTL;
  const payload = `${userId}:${docPath}:${expiry}`;
  const sig = crypto.createHmac("sha256", docTokenSecret()).update(payload).digest("hex");
  return Buffer.from(JSON.stringify({ u: userId, d: docPath, e: expiry, s: sig })).toString("base64url");
}

export function verifyDocToken(token: string): { userId: string; docPath: string } | null {
  try {
    const { u: userId, d: docPath, e: expiry, s: sig } = JSON.parse(
      Buffer.from(token, "base64url").toString("utf8"),
    );
    if (!userId || !docPath || !expiry || !sig) return null;
    if (Math.floor(Date.now() / 1000) > expiry) return null;
    const payload = `${userId}:${docPath}:${expiry}`;
    const expected = crypto.createHmac("sha256", docTokenSecret()).update(payload).digest("hex");
    const a = Buffer.from(sig, "hex");
    const b = Buffer.from(expected, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return { userId, docPath };
  } catch {
    return null;
  }
}

// ── Proof-of-Address File Upload ──────────────────────────────────────────────
// Uploads are buffered in memory and handed to the document storage layer
// (src/storage), which writes them to S3 in production. Objects are private;
// access requires a valid signed doc token generated by an admin-only endpoint.
// Accepted: JPG, PNG, WebP, PDF. Max size: 5 MB.

/*
 * Memory storage, not disk.
 *
 * This used to be `multer.diskStorage` writing into `uploads/kyc-docs`, with the
 * directory created as an import-time side effect. Two problems, one of them
 * serious:
 *
 *   - Railway's container filesystem is ephemeral, so every identity document a
 *     customer uploaded was destroyed on the next deploy or restart. The
 *     database kept pointing at a file that no longer existed, and the KYC
 *     review queue showed applications whose evidence had silently evaporated.
 *     These are AML records with a retention obligation.
 *   - The `mkdirSync` at module load ran in every process that imported this
 *     module, including `verify-bundle.mjs`, and would throw outright on a
 *     read-only filesystem.
 *
 * Buffering is safe here because the limit is 5 MB and the file is written
 * straight through to storage on the same request; nothing accumulates.
 */
export const kycUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = [".jpg", ".jpeg", ".png", ".pdf", ".webp"];
    if (allowed.includes(path.extname(file.originalname).toLowerCase())) return cb(null, true);
    cb(new Error("Only JPG, PNG, PDF, or WebP files are accepted"));
  },
});

// ── NIN handling note ────────────────────────────────────────────────────────
// There is deliberately NO verifyNin helper here — but NOT because the endpoint
// is fake.
//
// This note used to claim `/api/v1/identity/initiate` was "invented" and "does
// not exist in the official documentation". That was wrong, and dangerously so:
// the endpoint is in 9PSB's official Postman collection with saved example
// responses, the v3 PDF defers to that collection, and `psb-waas.ts`
// (identityInitiate / identityVerifyOtp) documents it accurately. 9PSB have since
// confirmed its behaviour directly: in staging the OTP is always 123456, and in
// production the OTP goes to the phone number tied to the NIN/BVN record.
//
// It is live code on the Tier 1 BVN path. Do not delete it as dead "invented"
// code, which is what the previous note invited.
//
// The reason no NIN helper lives here is a different one: 9PSB have confirmed
// that standalone NIN verification / Tier 2 is NOT available in the sandbox, and
// the tier itself may only be raised by the provider. So a NIN is validated as
// part of:
//   • §3  open_wallet    — nationalIdentityNo + ninUserId at wallet creation
//   • §6a wallet_upgrade — nin, for a tier 2/3 upgrade
// Use PaymentService.upgradeWalletTier() for tier upgrades. Never grant a tier
// locally from a form submission — only the provider may raise it.
