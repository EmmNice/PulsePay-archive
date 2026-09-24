import { and, desc, eq, sql } from "drizzle-orm";
import { limitUpgradeRequests, users } from "@workspace/db";
import { db } from "./db.js";
import { MIN_TIER_FOR_UPGRADE, PREMIUM_VIP_GRANT } from "./limits.js";

export const LIMIT_UPGRADE_STATUS = {
  PENDING_VIP_REVIEW: "PENDING_VIP_REVIEW",
  APPROVED: "APPROVED",
  REJECTED: "REJECTED",
} as const;

export type LimitUpgradeStatus = (typeof LIMIT_UPGRADE_STATUS)[keyof typeof LIMIT_UPGRADE_STATUS];

export const INCOME_SOURCES = [
  { id: "HIGH_VOLUME_TRADING", label: "High-Volume Trading" },
  { id: "SALARY_EXECUTIVE", label: "Salary/Executive" },
  { id: "INVESTMENTS", label: "Investments" },
  { id: "PERSONAL_BUSINESS", label: "Personal Business" },
] as const;

export type IncomeSourceId = (typeof INCOME_SOURCES)[number]["id"];

export const VOLUME_BANDS = [
  { id: "NGN_5M_10M", label: "₦5M – ₦10M" },
  { id: "NGN_10M_20M", label: "₦10M – ₦20M" },
  { id: "NGN_20M_PLUS", label: "₦20M+" },
] as const;

export type VolumeBandId = (typeof VOLUME_BANDS)[number]["id"];

export function isIncomeSource(value: unknown): value is IncomeSourceId {
  return INCOME_SOURCES.some((s) => s.id === value);
}

export function isVolumeBand(value: unknown): value is VolumeBandId {
  return VOLUME_BANDS.some((b) => b.id === value);
}

export function incomeSourceLabel(id: string): string {
  return INCOME_SOURCES.find((s) => s.id === id)?.label ?? id;
}

export function volumeBandLabel(id: string): string {
  return VOLUME_BANDS.find((b) => b.id === id)?.label ?? id;
}

export { MIN_TIER_FOR_UPGRADE, PREMIUM_VIP_GRANT } from "./limits.js";

export interface SubmitInput {
  userId: string;
  documentKey: string;
  incomeSource: IncomeSourceId;
  expectedMonthlyVolume: VolumeBandId;
  address: string;
}

export type SubmitResult =
  | { ok: true; requestId: number }
  | { ok: false; code: "TIER_TOO_LOW" | "ALREADY_PENDING" | "ALREADY_GRANTED"; message: string };

export async function submitLimitUpgradeRequest(input: SubmitInput): Promise<SubmitResult> {
  const [user] = await db
    .select({
      kycTier: users.kycTier,
      premiumVipGrantedAt: users.premiumVipGrantedAt,
    })
    .from(users)
    .where(eq(users.id, input.userId));

  if (!user || (user.kycTier ?? 0) < MIN_TIER_FOR_UPGRADE) {
    return {
      ok: false,
      code: "TIER_TOO_LOW",
      message:
        "You must complete Tier 3 verification before requesting a high-volume limit upgrade.",
    };
  }

  if (user.premiumVipGrantedAt) {
    return {
      ok: false,
      code: "ALREADY_GRANTED",
      message: "Your account already has Ultimate limits.",
    };
  }

  try {
    const [row] = await db
      .insert(limitUpgradeRequests)
      .values({
        userId: input.userId,
        status: LIMIT_UPGRADE_STATUS.PENDING_VIP_REVIEW,
        documentKey: input.documentKey,
        incomeSource: input.incomeSource,
        expectedMonthlyVolume: input.expectedMonthlyVolume,
        address: input.address,
      })
      .returning({ id: limitUpgradeRequests.id });
    return { ok: true, requestId: row!.id };
  } catch (err: any) {
    if (isUniqueViolation(err)) {
      return {
        ok: false,
        code: "ALREADY_PENDING",
        message: "Your limit upgrade request is already being reviewed.",
      };
    }
    throw err;
  }
}

function isUniqueViolation(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: any = err;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    if (cur.code === "23505") return true;
    cur = cur.cause;
  }
  return false;
}

export type ReviewAction = "APPROVE" | "REJECT";

export type ReviewResult =
  | { ok: true; action: ReviewAction; userId: string }
  | { ok: false; code: "NOT_FOUND" | "NOT_PENDING" | "REASON_REQUIRED"; message: string };

export async function reviewLimitUpgradeRequest(opts: {
  requestId: number;
  action: ReviewAction;
  adminId: string;
  reason?: string | null;
  now?: Date;
}): Promise<ReviewResult> {
  const now = opts.now ?? new Date();
  const reason = (opts.reason ?? "").trim();

  if (opts.action === "REJECT" && !reason) {
    return {
      ok: false,
      code: "REASON_REQUIRED",
      message: "A reason is required when refusing a limit upgrade.",
    };
  }

  return await db.transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(limitUpgradeRequests)
      .where(eq(limitUpgradeRequests.id, opts.requestId))
      .for("update");

    if (!request) {
      return { ok: false as const, code: "NOT_FOUND" as const, message: "Request not found." };
    }
    if (request.status !== LIMIT_UPGRADE_STATUS.PENDING_VIP_REVIEW) {
      return {
        ok: false as const,
        code: "NOT_PENDING" as const,
        message: `This request has already been ${request.status.toLowerCase()}.`,
      };
    }

    if (opts.action === "REJECT") {
      await tx
        .update(limitUpgradeRequests)
        .set({
          status: LIMIT_UPGRADE_STATUS.REJECTED,
          reviewedBy: opts.adminId,
          reviewedAt: now,
          rejectionReason: reason,
        })
        .where(eq(limitUpgradeRequests.id, request.id));
      return { ok: true as const, action: "REJECT" as const, userId: request.userId };
    }

    const [user] = await tx
      .select({ kycTier: users.kycTier })
      .from(users)
      .where(eq(users.id, request.userId))
      .for("update");

    if (!user || (user.kycTier ?? 0) < MIN_TIER_FOR_UPGRADE) {
      return {
        ok: false as const,
        code: "NOT_PENDING" as const,
        message:
          "This customer is no longer Tier 3 verified, so a high-volume limit cannot be granted.",
      };
    }

    await tx
      .update(users)
      .set({
        premiumVipDailyNgn: String(PREMIUM_VIP_GRANT.dailyNgn),
        premiumVipPerTxnNgn: String(PREMIUM_VIP_GRANT.perTxnNgn),
        premiumVipBalanceUncapped: PREMIUM_VIP_GRANT.balanceUncapped,
        premiumVipGrantedAt: now,
        premiumVipGrantedBy: opts.adminId,
      })
      .where(eq(users.id, request.userId));

    await tx
      .update(limitUpgradeRequests)
      .set({
        status: LIMIT_UPGRADE_STATUS.APPROVED,
        reviewedBy: opts.adminId,
        reviewedAt: now,
        rejectionReason: null,
        grantedDailyNgn: String(PREMIUM_VIP_GRANT.dailyNgn),
        grantedPerTxnNgn: String(PREMIUM_VIP_GRANT.perTxnNgn),
        grantedBalanceUncapped: PREMIUM_VIP_GRANT.balanceUncapped,
      })
      .where(eq(limitUpgradeRequests.id, request.id));

    return { ok: true as const, action: "APPROVE" as const, userId: request.userId };
  });
}

export async function latestRequestFor(userId: string) {
  const [row] = await db
    .select()
    .from(limitUpgradeRequests)
    .where(eq(limitUpgradeRequests.userId, userId))
    .orderBy(desc(limitUpgradeRequests.submittedAt))
    .limit(1);
  return row ?? null;
}

export async function pendingUpgradeRequests(limit = 100) {
  return await db
    .select({
      id: limitUpgradeRequests.id,
      userId: limitUpgradeRequests.userId,
      status: limitUpgradeRequests.status,
      documentKey: limitUpgradeRequests.documentKey,
      incomeSource: limitUpgradeRequests.incomeSource,
      expectedMonthlyVolume: limitUpgradeRequests.expectedMonthlyVolume,
      address: limitUpgradeRequests.address,
      submittedAt: limitUpgradeRequests.submittedAt,
      firstName: users.firstName,
      lastName: users.lastName,
      email: users.email,
      phone: users.phone,
      kycTier: users.kycTier,
      riskRating: users.riskRating,
      accountType: users.accountType,
      createdAt: users.createdAt,
      isSuspended: users.isSuspended,
      pndRestrictedAt: users.pndRestrictedAt,
      isManuallyLocked: users.isManuallyLocked,
      premiumVipGrantedAt: users.premiumVipGrantedAt,
    })
    .from(limitUpgradeRequests)
    .innerJoin(users, eq(users.id, limitUpgradeRequests.userId))
    .where(eq(limitUpgradeRequests.status, LIMIT_UPGRADE_STATUS.PENDING_VIP_REVIEW))
    .orderBy(limitUpgradeRequests.submittedAt)
    .limit(limit);
}

export async function documentBelongsToRequest(userId: string, documentKey: string): Promise<boolean> {
  const [row] = await db
    .select({ id: limitUpgradeRequests.id })
    .from(limitUpgradeRequests)
    .where(
      and(
        eq(limitUpgradeRequests.userId, userId),
        eq(limitUpgradeRequests.documentKey, documentKey),
      ),
    )
    .limit(1);
  return !!row;
}

export async function pendingUpgradeCount(): Promise<number> {
  try {
    const [row] = await db
      .select({ n: sql<string>`count(*)` })
      .from(limitUpgradeRequests)
      .where(eq(limitUpgradeRequests.status, LIMIT_UPGRADE_STATUS.PENDING_VIP_REVIEW));
    const n = Number.parseInt(row?.n ?? "0", 10);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}
