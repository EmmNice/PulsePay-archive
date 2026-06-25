/**
 * PulsePay Security Layer
 * - Rate limiting (general API, financial endpoints, auth)
 * - Duplicate transaction prevention
 * - Allawee webhook HMAC-SHA256 signature verification
 */

import rateLimit from "express-rate-limit";
import crypto from "crypto";
import type { Response } from "express";
import { db } from "./db";
import { transactions, bankTransfers } from "@shared/schema";
import { and, eq, gte, sql } from "drizzle-orm";

const DUPLICATE_WINDOW_MS = 120_000; // 120 seconds

// ── Rate Limiters ─────────────────────────────────────────────────────────────

/** General API guard — 120 requests / minute per IP */
export const generalApiLimiter = rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests — please slow down." },
});

/**
 * Financial endpoint guard — 10 requests / minute per authenticated user.
 * Applies to: airtime, data, cable, electricity, all transfers.
 */
export const financialLimiter = rateLimit({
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

/** Auth endpoint guard — 10 attempts per 15 minutes per IP */
export const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    message: "Too many sign-in attempts. Please try again in 15 minutes.",
  },
});

// ── Duplicate Transaction Prevention ─────────────────────────────────────────

export const DUPLICATE_RESPONSE = {
  code: "DUPLICATE_TRANSACTION",
  message:
    "An identical transaction was detected within the last 2 minutes. " +
    "To prevent accidental double-debits, this request has been blocked. " +
    "Please wait 2 minutes or check your transaction history to confirm the first payment went through.",
  waitSeconds: 120,
};

/**
 * Detect a duplicate utility debit (airtime / data / cable TV / electricity).
 * Returns true when the same wallet debited the same amount for the same
 * recipient identifier (phone / meter / smartcard number) in the last 120 s.
 */
export async function checkDuplicateUtilityTx(
  walletId: number,
  amount: number,
  recipientId: string,
  type: string,
): Promise<boolean> {
  const windowStart = new Date(Date.now() - DUPLICATE_WINDOW_MS);
  const rows = await db
    .select({ id: transactions.id })
    .from(transactions)
    .where(
      and(
        eq(transactions.fromWalletId, walletId),
        eq(transactions.type, type),
        gte(transactions.createdAt, windowStart),
        sql`CAST(${transactions.amount} AS numeric) = CAST(${amount.toFixed(2)} AS numeric)`,
        sql`${transactions.note} ILIKE ${`%${recipientId}%`}`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Detect a duplicate external bank transfer.
 * Returns true when the same user sent the same amount to the same account
 * number within the last 120 s.
 */
export async function checkDuplicateExternalTransfer(
  userId: string,
  amount: number,
  accountNumber: string,
): Promise<boolean> {
  const windowStart = new Date(Date.now() - DUPLICATE_WINDOW_MS);
  const rows = await db
    .select({ id: bankTransfers.id })
    .from(bankTransfers)
    .where(
      and(
        eq(bankTransfers.userId, userId),
        eq(bankTransfers.recipientAccountNumber, accountNumber),
        gte(bankTransfers.createdAt, windowStart),
        sql`CAST(${bankTransfers.amount} AS numeric) = CAST(${amount.toFixed(2)} AS numeric)`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Detect a duplicate internal wallet-to-wallet transfer.
 * Returns true when the same sender sent the same amount to the same recipient
 * wallet within the last 120 s.
 */
export async function checkDuplicateInternalTransfer(
  fromWalletId: number,
  toWalletId: number,
  amount: number,
): Promise<boolean> {
  const windowStart = new Date(Date.now() - DUPLICATE_WINDOW_MS);
  const rows = await db
    .select({ id: transactions.id })
    .from(transactions)
    .where(
      and(
        eq(transactions.fromWalletId, fromWalletId),
        eq(transactions.toWalletId, toWalletId),
        eq(transactions.type, "transfer_out"),
        gte(transactions.createdAt, windowStart),
        sql`CAST(${transactions.amount} AS numeric) = CAST(${amount.toFixed(2)} AS numeric)`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

// ── Allawee Webhook Signature Verification ────────────────────────────────────

const ALLAWEE_API_KEY = process.env.ALLAWEE_API_KEY ?? "";

/**
 * Verify an Allawee webhook payload using HMAC-SHA256.
 * Allawee signs the raw request body with the API key and sends the hex digest
 * in the `x-allawee-signature` header (optionally prefixed with "sha256=").
 */
export function verifyAllaweeSignature(
  rawBody: Buffer | string,
  receivedSignature: string,
): boolean {
  if (!ALLAWEE_API_KEY) {
    console.warn("[Allawee Webhook] ALLAWEE_API_KEY not configured — cannot verify signature.");
    return false;
  }
  const computed = crypto
    .createHmac("sha256", ALLAWEE_API_KEY)
    .update(rawBody)
    .digest("hex");
  const received = receivedSignature.replace(/^sha256=/, "");
  try {
    return crypto.timingSafeEqual(
      Buffer.from(computed, "hex"),
      Buffer.from(received, "hex"),
    );
  } catch {
    return false;
  }
}
