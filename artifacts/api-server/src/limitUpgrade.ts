/**
 * Premium VIP limit upgrades — the request, the review, and the grant.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * A Tier 3 customer who moves large volumes asks for a higher ceiling, uploads a recent
 * proof of address, and an administrator approves or refuses it. Approval raises that ONE
 * customer's daily and per-transaction ceilings to the licensed maximum and waives their
 * maximum-balance cap.
 *
 * ## Why the obvious implementation would have been wrong twice
 *
 * The natural reading of "set max_daily_transfer_ngn = 5,000,000" is to write that key. It
 * is the wrong move for two independent reasons:
 *
 *   1. `bank_controls` is a flat GLOBAL key/value table with no `user_id`. Writing it would
 *      raise the ceiling for every customer on the platform at once.
 *   2. Nothing on the money path reads those keys. Grepping the server, `max_daily_transfer_ngn`
 *      appears only in `controls.ts` (its declaration and default) and the two admin routes
 *      that display and edit it. So it would ALSO have had no effect — the worst combination,
 *      because the admin sees the number change and believes the upgrade is live.
 *
 * The limits that actually bind are `TIER_LIMITS` in `limits.ts`, keyed by tier and shared by
 * every customer at that tier. So this feature required genuinely new per-user state, which is
 * the `premium_vip_*` columns on `users`, applied by `applyPremiumVip` inside the pure
 * `evaluateSpend` so the pre-flight middleware and the binding in-transaction check cannot
 * disagree.
 */

import { and, desc, eq, sql } from "drizzle-orm";
import { limitUpgradeRequests, users } from "@workspace/db";
import { db } from "./db.js";
import { MIN_TIER_FOR_UPGRADE, PREMIUM_VIP_GRANT } from "./limits.js";

/** Workflow states. Text in the database, per the no-pgEnum convention. */
export const LIMIT_UPGRADE_STATUS = {
  /** Submitted, awaiting an administrator. The state the brief names. */
  PENDING_VIP_REVIEW: "PENDING_VIP_REVIEW",
  APPROVED: "APPROVED",
  REJECTED: "REJECTED",
} as const;

export type LimitUpgradeStatus = (typeof LIMIT_UPGRADE_STATUS)[keyof typeof LIMIT_UPGRADE_STATUS];

/**
 * Declared primary source of income.
 *
 * A closed list, not free text. It is a compliance answer that a human reads next to a bank
 * statement, and free text cannot be reported on or compared across applicants. The wire
 * values are stable identifiers; the labels are what a customer reads.
 */
export const INCOME_SOURCES = [
  { id: "HIGH_VOLUME_TRADING", label: "High-Volume Trading" },
  { id: "SALARY_EXECUTIVE", label: "Salary/Executive" },
  { id: "INVESTMENTS", label: "Investments" },
  { id: "PERSONAL_BUSINESS", label: "Personal Business" },
] as const;

export type IncomeSourceId = (typeof INCOME_SOURCES)[number]["id"];

/**
 * Declared expected monthly throughput.
 *
 * Bands rather than a figure, because the number is self-declared and unverifiable — a band
 * is an honest representation of how much precision the answer really has, and it is what the
 * reviewer compares against the account's actual history.
 */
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

/** The customer-facing label for a stored id, for emails and the admin table. */
export function incomeSourceLabel(id: string): string {
  return INCOME_SOURCES.find((s) => s.id === id)?.label ?? id;
}

export function volumeBandLabel(id: string): string {
  return VOLUME_BANDS.find((b) => b.id === id)?.label ?? id;
}

/*
 * The tier gate and the granted figures live in `limits.ts`, beside the ceiling they are clamped
 * against — a constant describing policy should not require a database connection to read, and
 * keeping the gate next to `applyPremiumVip` is what stops the workflow and the enforcement
 * disagreeing about who qualifies. Re-exported so callers have one import.
 */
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

/**
 * Record a request, refusing the three states in which it makes no sense.
 *
 * The tier is re-read here rather than trusted from the caller: the upload route checks it
 * too, but between the upload and this insert a compliance action could have demoted the
 * account, and the tier gate is the whole basis on which the ceiling would later be raised.
 */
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
      message: "Your account already has Premium VIP limits.",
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
    /*
     * `limit_upgrade_requests_one_open_idx` refused a second PENDING row.
     *
     * Narrowly caught: only a unique violation becomes "already pending". Anything else must
     * still surface, because treating a real database failure as a duplicate would tell the
     * customer their application is in a queue it never reached.
     *
     * Checked as a race rather than with a SELECT-then-INSERT because two taps on a slow
     * connection are genuinely concurrent, and the check-then-act version loses that race.
     */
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

/** Postgres 23505, however the driver wrapped it. */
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

/**
 * Approve or refuse a request.
 *
 * ## Why the grant and the decision are written in one transaction
 *
 * Approval does two things: it marks the request APPROVED and it raises the customer's
 * ceiling. Split across two statements, a crash between them leaves either a customer with
 * elevated limits and no record of why — an unexplained ₦5m ceiling in an audit — or a
 * request marked approved whose limits never moved, which the customer experiences as the
 * upgrade silently not working. Both are worse than the operation simply failing.
 */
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
    /*
     * Claimed under `FOR UPDATE`, and the pending state is re-asserted inside the lock. Two
     * administrators opening the queue at the same moment is ordinary, and without this the
     * second decision would overwrite the first — including overwriting an approval with a
     * rejection while leaving the granted ceiling in place.
     */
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

    /*
     * The tier is re-checked HERE, inside the transaction, immediately before the ceiling is
     * raised. A request can sit in the queue for days, and compliance may have demoted the
     * account in the meantime — granting ₦5m to an account that is no longer Tier 3 because
     * the queue row still says it was would be exactly the kind of stale-read failure the
     * rest of this codebase takes trouble to avoid.
     */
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
        // Frozen at approval, so a later change to PREMIUM_VIP_GRANT does not rewrite
        // history about what this customer was actually granted.
        grantedDailyNgn: String(PREMIUM_VIP_GRANT.dailyNgn),
        grantedPerTxnNgn: String(PREMIUM_VIP_GRANT.perTxnNgn),
        grantedBalanceUncapped: PREMIUM_VIP_GRANT.balanceUncapped,
      })
      .where(eq(limitUpgradeRequests.id, request.id));

    return { ok: true as const, action: "APPROVE" as const, userId: request.userId };
  });
}

/** The customer's own view: their latest request, whatever state it is in. */
export async function latestRequestFor(userId: string) {
  const [row] = await db
    .select()
    .from(limitUpgradeRequests)
    .where(eq(limitUpgradeRequests.userId, userId))
    .orderBy(desc(limitUpgradeRequests.submittedAt))
    .limit(1);
  return row ?? null;
}

/**
 * The review queue, with the account context a reviewer needs.
 *
 * The brief asks the admin to "inspect user account health", and the useful shape of that is
 * the figures a human weighs against a declared volume band: how long the account has
 * existed, what tier it holds, its risk rating, and whether it is under any restriction.
 * Deliberately joined here rather than fetched per-row by the client, which would be one
 * request per queue entry.
 */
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

/**
 * Confirm a signed document token really belongs to a limit-upgrade request.
 *
 * The token scheme (`generateDocToken`) is generic — an HMAC over `userId:path:expiry` — so
 * the binding to a particular document store happens at redemption. The Tier 3 route binds
 * against `users.kyc_doc_path`; this binds against `limit_upgrade_requests.document_key`.
 *
 * Without a separate check a token minted to view one document could stream the other, which
 * is the reason `profile_change_requests` already keeps its own key rather than sharing the
 * KYC column.
 */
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

/** Count of open requests, for the admin nav badge. Never throws. */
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
