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

export type { KycTier };

export {
  assertKycEncryptionConfigured,
  encryptPii,
  decryptPii,
  looksLikePiiCiphertext,
} from "./piiCrypto.js";

export { CBN_REACTIVATION_DAILY_LIMIT };

export const enforceKycLimits = async (req: any, res: any, next: any): Promise<void> => {
  try {
    const userId: string = req.localUser?.id ?? req.user?.claims?.sub ?? req.user?.id ?? "";
    if (!userId) return next();

    const [userRow] = await db
      .select({
        kycTier: users.kycTier,
        bvnVerified: users.bvnVerified,
        accountType: users.accountType,
        reactivationLimitUntil: users.reactivationLimitUntil,
        accountLockedUntil: users.accountLockedUntil,
        isManuallyLocked: users.isManuallyLocked,
        transferHoldUntil: users.transferHoldUntil,
        transferHoldReason: users.transferHoldReason,
        pndRestrictedAt: users.pndRestrictedAt,
        premiumVipDailyNgn: users.premiumVipDailyNgn,
        premiumVipPerTxnNgn: users.premiumVipPerTxnNgn,
        premiumVipBalanceUncapped: users.premiumVipBalanceUncapped,
      })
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

    const restriction = evaluateSpend({
      tier: normalizeTier(userRow?.kycTier),
      accountType: userRow?.accountType ?? null,
      amount: 0,
      spent: 0,
      transfersRestrictedUntil: userRow?.accountLockedUntil ?? null,
      isManuallyLocked: userRow?.isManuallyLocked ?? null,
      transferHoldUntil: userRow?.transferHoldUntil ?? null,
      transferHoldReason: userRow?.transferHoldReason ?? null,
      pndRestrictedAt: userRow?.pndRestrictedAt ?? null,
    });
    if (restriction) {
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

    const spent = await sumDailySpend(db, walletRow.id);
    const hourly = await measureVelocity(db, walletRow.id, rolling1hStart());
    const daily = await measureVelocity(db, walletRow.id, rolling24hStart());
    const configured = await effectiveTierLimits(db);

    const rejection = evaluateSpend({
      tier: normalizeTier(userRow?.kycTier),
      accountType: userRow?.accountType ?? null,
      amount,
      spent,
      reactivationLimitUntil: userRow?.reactivationLimitUntil ?? null,
      premiumVip: userRow ? premiumVipGrantFrom(userRow) : null,
      hourly,
      dailyCount: daily.count,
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
    console.error("[enforceKycLimits] Error (fail-closed):", err?.message);
    res.status(503).json({
      code: "LIMIT_CHECK_UNAVAILABLE",
      message: "We couldn't verify your transaction limit right now. Please try again in a moment.",
    });
  }
};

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

const DOC_TOKEN_TTL = 60;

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

export function generateDocToken(userId: string, docPath: string, ttlSeconds: number = DOC_TOKEN_TTL): string {
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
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

export const kycUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = [".jpg", ".jpeg", ".png", ".pdf", ".webp"];
    if (allowed.includes(path.extname(file.originalname).toLowerCase())) return cb(null, true);
    cb(new Error("Only JPG, PNG, PDF, or WebP files are accepted"));
  },
});
