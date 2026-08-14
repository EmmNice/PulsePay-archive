/**
 * KYC Infrastructure Module
 *
 * Provides:
 *  - KYC_TIERS   — authoritative tier config (daily limits + balance caps)
 *  - encryptPii / decryptPii — AES-256-GCM encryption for BVN and NIN at rest
 *  - enforceKycLimits — Express middleware applied to all outbound payment routes
 *  - generateDocToken / verifyDocToken — 60-second HMAC-signed doc access tokens
 *  - kycUpload — multer instance for proof-of-address file uploads
 */

import crypto from "crypto";
import path from "path";
import fs from "fs";
import multer from "multer";
import { db } from "./db";
import { wallets, transactions } from "@workspace/db";
import { users } from "@workspace/db";
import { eq, sql, and, gte } from "drizzle-orm";
import { isProduction } from "./env";

// ── KYC Tier Configuration ────────────────────────────────────────────────────
// Single source of truth. All routes and middleware derive limits from here.
// Tier 3 balance cap is unlimited (represented as Number.MAX_SAFE_INTEGER).
export const KYC_TIERS = {
  0: { label: "Basic Profile",    dailyLimit: 3_000,         balanceCap: 20_000 },
  1: { label: "Verified Wallet",  dailyLimit: 50_000,        balanceCap: 300_000 },
  2: { label: "Premium Wallet",   dailyLimit: 200_000,       balanceCap: 500_000 },
  3: { label: "Ultimate Wallet",  dailyLimit: 2_000_000,     balanceCap: Number.MAX_SAFE_INTEGER },
} as const;

export type KycTier = 0 | 1 | 2 | 3;

// ── PII Encryption (AES-256-GCM) ─────────────────────────────────────────────
// BVN and NIN must NEVER be logged in plain text or stored unencrypted.
// Algorithm: AES-256-GCM (authenticated encryption — detects tampering).
// Storage format: "<12-byte-iv-hex>:<16-byte-authtag-hex>:<ciphertext-hex>"
//
// Required env var: KYC_ENCRYPTION_KEY — 64-char hex string (32 bytes).
// Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

let _encKeyWarned = false;

/**
 * Durable identity sessions must never use the development fallback key.
 * Call this before persisting recoverable BVN/DOB/phone data.
 */
export function assertKycEncryptionConfigured(): void {
  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("KYC_ENCRYPTION_KEY must be a valid 64-character hexadecimal key");
  }
}

function getEncKey(): Buffer {
  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (hex && hex.length === 64) return Buffer.from(hex, "hex");

  /*
   * In production there is no fallback.
   *
   * This used to derive a key from the literal string
   * "pulsepay_dev_kyc_key_not_for_prod" and carry on with a console.error. The
   * consequence was worse than storing plaintext: every BVN and NIN was
   * AES-256-GCM encrypted with a key printed in the source, so the ciphertext
   * looked protected in the database, passed any "is PII encrypted?" review, and
   * was decryptable by anyone who could read this repository.
   *
   * A missing key is now a hard failure on the encrypt/decrypt path. That means a
   * misconfigured production deploy cannot verify KYC at all — which is the
   * correct outcome, because the alternative is silently accumulating identity
   * numbers nobody can protect.
   */
  if (isProduction) {
    throw new Error(
      "KYC_ENCRYPTION_KEY is not set or is not 64 hex characters. Refusing to " +
        "encrypt or decrypt identity data with a fallback key in production.",
    );
  }
  if (!_encKeyWarned) {
    console.error(
      "[KYC] WARNING: KYC_ENCRYPTION_KEY not set or invalid. Using a deterministic " +
        "DEVELOPMENT key — identity data written now is NOT protected and cannot be " +
        "migrated to a real key later. This throws in production.",
    );
    _encKeyWarned = true;
  }
  const fallback = Buffer.alloc(32);
  Buffer.from("pulsepay_dev_kyc_key_not_for_prod").copy(fallback);
  return fallback;
}

export function encryptPii(plaintext: string): string {
  const key = getEncKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptPii(ciphertext: string): string {
  const key = getEncKey();
  const parts = ciphertext.split(":");
  if (parts.length !== 3) throw new Error("Invalid PII ciphertext format");
  const [ivHex, authTagHex, encHex] = parts;
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(authTagHex, "hex"));
  return decipher.update(Buffer.from(encHex, "hex"), undefined, "utf8") + decipher.final("utf8");
}

// ── enforceKycLimits Middleware ───────────────────────────────────────────────
// Applied to every outbound payment and transfer route.
// Sums all successful debits in the rolling 24-hour window and blocks
// the request if adding the request amount would breach the user's tier daily limit.
// Fails CLOSED on internal error — a limit-check failure must never allow an
// unbounded transfer to pass through.
export const CBN_REACTIVATION_DAILY_LIMIT = 20_000;

export const enforceKycLimits = async (req: any, res: any, next: any): Promise<void> => {
  try {
    // Local email/password users carry their id on req.localUser; OIDC users on req.user.claims.
    // Missing this previously meant the daily limit was bypassed for ALL local-auth users.
    const userId: string = req.localUser?.id ?? req.user?.claims?.sub ?? req.user?.id ?? "";
    if (!userId) return next();

    const [userRow] = await db
      .select({ kycTier: users.kycTier, bvnVerified: users.bvnVerified, reactivationLimitUntil: users.reactivationLimitUntil })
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

    const amount = parseFloat(req.body?.amount ?? req.body?.amountNgn);
    if (!isFinite(amount) || amount <= 0) return next();

    // ── CBN: 24-hour reactivation limit (takes precedence over KYC tier limits) ──
    if (userRow?.reactivationLimitUntil && userRow.reactivationLimitUntil > new Date()) {
      if (amount > CBN_REACTIVATION_DAILY_LIMIT) {
        res.status(400).json({
          code: "CBN_REACTIVATION_LIMIT",
          message: `A ₦${CBN_REACTIVATION_DAILY_LIMIT.toLocaleString("en-NG")} per-transaction limit applies to your account for 24 hours after switching devices, as required by CBN regulations.`,
        });
        return;
      }
    }
    // ─────────────────────────────────────────────────────────────────────────────

    const tier = Math.min(Math.max(userRow?.kycTier ?? 0, 0), 3) as KycTier;

    // Use the CBN reactivation daily cap if within the window, otherwise KYC tier limit
    const effectiveDailyLimit = (userRow?.reactivationLimitUntil && userRow.reactivationLimitUntil > new Date())
      ? CBN_REACTIVATION_DAILY_LIMIT
      : KYC_TIERS[tier].dailyLimit;
    const { dailyLimit } = { dailyLimit: effectiveDailyLimit };

    const [walletRow] = await db
      .select({ id: wallets.id })
      .from(wallets)
      .where(eq(wallets.userId, userId));

    if (!walletRow) return next();

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [{ total }] = await db
      .select({ total: sql<string>`coalesce(sum(${transactions.amount}), '0')` })
      .from(transactions)
      .where(
        and(
          eq(transactions.fromWalletId, walletRow.id),
          eq(transactions.status, "completed"),
          gte(transactions.createdAt, since),
        ),
      );

    const spent = parseFloat(total ?? "0");
    if (spent + amount > dailyLimit) {
      const remaining = Math.max(0, dailyLimit - spent);
      res.status(400).json({
        code: "KYC_DAILY_LIMIT_EXCEEDED",
        message:
          `Daily transaction limit of ₦${dailyLimit.toLocaleString("en-NG")} reached. ` +
          `You have ₦${remaining.toLocaleString("en-NG")} remaining today.` +
          (tier < 3 ? ` Complete Tier ${tier + 1} verification to increase your limits.` : ""),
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
// Files are stored in a private server-side directory, never exposed publicly.
// Access requires a valid signed doc token generated by an admin-only endpoint.
// Accepted: JPG, PNG, WebP, PDF. Max size: 5 MB.

export const KYC_UPLOAD_DIR = path.join(process.cwd(), "uploads", "kyc-docs");
if (!fs.existsSync(KYC_UPLOAD_DIR)) fs.mkdirSync(KYC_UPLOAD_DIR, { recursive: true });

const diskStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, KYC_UPLOAD_DIR),
  filename: (_req, _file, cb) => {
    const rawExt = path.extname(_file.originalname).replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 4);
    cb(null, `${crypto.randomUUID()}.${rawExt || "bin"}`);
  },
});

export const kycUpload = multer({
  storage: diskStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = [".jpg", ".jpeg", ".png", ".pdf", ".webp"];
    if (allowed.includes(path.extname(file.originalname).toLowerCase())) return cb(null, true);
    cb(new Error("Only JPG, PNG, PDF, or WebP files are accepted"));
  },
});

// ── NIN handling note ────────────────────────────────────────────────────────
// There is deliberately NO verifyNin helper here.
//
// 9PSB WAAS has no standalone NIN-verification endpoint. A prior build called an
// invented `/api/v1/identity/initiate`, which does not exist in the official
// "WALLET AS A SERVICE (Version 3)" documentation. A NIN is validated by the
// provider as part of:
//   • §3  open_wallet    — nationalIdentityNo + ninUserId at wallet creation
//   • §6a wallet_upgrade — nin, for a tier 2/3 upgrade
// Use PaymentService.upgradeWalletTier() for tier upgrades. Never grant a tier
// locally from a form submission — only the provider may raise it.
