/**
 * Transaction Limits — SINGLE SOURCE OF TRUTH
 * ============================================
 *
 * Every tier limit in PulsePay is defined here and nowhere else. Before this
 * module the same numbers were duplicated in four places that had already
 * drifted apart:
 *
 *   - kyc.ts KYC_TIERS                     (daily + balance, Tier 2 daily wrong)
 *   - handleInboundWebhook.ts KYC_BALANCE_CAPS
 *   - routes.ts ADMIN_BALANCE_CAPS         (plus a stray `?? 50_000` default)
 *   - routes.ts TIER_DAILY_LIMITS / TIER_BALANCE_LIMITS  (dead, never read)
 *
 * A limit that is written down in four places is not a limit, it is four
 * different limits. All four now derive from `TIER_LIMITS` below.
 *
 * Three distinct caps per tier:
 *   perTransaction — largest single debit allowed
 *   daily          — total debits allowed in a rolling 24-hour window
 *   balanceCap     — largest balance the wallet may ever hold
 *
 * `perTransaction` did not exist anywhere in the codebase before this module.
 */

import { sql, and, eq, gte, ne, notInArray } from "drizzle-orm";
import { transactions, users, wallets } from "@workspace/db";
import { db } from "./db";
import { evaluateTransferHold } from "./transferHold";

/** Marker for "no ceiling". Comparisons work naturally; never rendered raw to users. */
export const UNLIMITED = Number.POSITIVE_INFINITY;

export type KycTier = 0 | 1 | 2 | 3;

export interface TierLimits {
  readonly label: string;
  readonly perTransaction: number;
  readonly daily: number;
  readonly balanceCap: number;
}

/**
 * Authoritative tier limits.
 *
 * "Maximum single/allowed spend limit" in the product spec is enforced as BOTH
 * a per-transaction and a rolling-24h ceiling at the same value. That is the
 * strictest reading consistent with the wording: a Tier 1 customer can neither
 * push a single debit above ₦50,000 nor exceed ₦50,000 across a day. Enforcing
 * only the daily total (the previous behaviour) satisfies "allowed spend" but
 * silently ignores "single".
 */
export const TIER_LIMITS: Readonly<Record<KycTier, TierLimits>> = {
  0: { label: "Basic Profile",   perTransaction: 3_000,     daily: 3_000,     balanceCap: 20_000 },
  1: { label: "Verified Wallet", perTransaction: 50_000,    daily: 50_000,    balanceCap: 300_000 },
  2: { label: "Premium Wallet",  perTransaction: 100_000,   daily: 100_000,   balanceCap: 500_000 },
  3: { label: "Ultimate Wallet", perTransaction: 2_000_000, daily: 2_000_000, balanceCap: 5_000_000 },
} as const;

// ── Account type ────────────────────────────────────────────────────────────

export type AccountType = "INDIVIDUAL" | "BUSINESS";

/**
 * A VERIFIED business account has no PulsePay-imposed ceiling on what it may
 * hold or move.
 *
 * "Unlimited" here means exactly one thing: these three numbers do not constrain
 * the account. It does NOT mean unchecked. A business payment still passes
 * through, in order:
 *
 *   - the fraud engine (`fraud/engine.ts`), which never consults tier or account
 *     type, so a business moving ₦50m is scored the same way as anyone else —
 *     within its limits and still capable of structuring
 *   - `enforceComplianceLimits`, which refuses a BLOCKED account
 *   - the balance check in the debit itself, which is arithmetic, not policy
 *   - the provider's own ceilings, which are not ours to raise
 *   - every admin control: suspension, restriction, service toggles
 *
 * Only the tier ceiling is lifted. Nothing else is.
 */
export const BUSINESS_LIMITS: TierLimits = {
  label: "Business Account",
  perTransaction: UNLIMITED,
  daily: UNLIMITED,
  balanceCap: UNLIMITED,
} as const;

export function normalizeAccountType(raw: string | null | undefined): AccountType {
  return String(raw ?? "").toUpperCase() === "BUSINESS" ? "BUSINESS" : "INDIVIDUAL";
}

/**
 * The limits that actually apply to an account.
 *
 * A business account is unlimited only once it is VERIFIED. An unverified
 * applicant is still an individual on individual limits — otherwise merely
 * *claiming* to be a business would lift every ceiling, which is precisely the
 * self-service escalation the brief rules out.
 */
export function limitsFor(input: {
  tier: number | null | undefined;
  accountType?: string | null;
}): TierLimits {
  return normalizeAccountType(input.accountType) === "BUSINESS"
    ? BUSINESS_LIMITS
    : TIER_LIMITS[normalizeTier(input.tier)];
}

/**
 * CBN device-change rule: for 24 hours after switching devices a flat
 * ₦20,000 ceiling applies, overriding the tier limits when it is stricter.
 */
export const CBN_REACTIVATION_DAILY_LIMIT = 20_000;

/** Clamp any stored tier value into the valid range. Defends against bad/legacy data. */
export function normalizeTier(raw: number | null | undefined): KycTier {
  const n = Math.floor(Number(raw ?? 0));
  if (!Number.isFinite(n) || n < 0) return 0;
  if (n > 3) return 3;
  return n as KycTier;
}

export function getTierLimits(raw: number | null | undefined): TierLimits {
  return TIER_LIMITS[normalizeTier(raw)];
}

/** Naira formatting that renders UNLIMITED as words rather than "∞". */
export function formatLimit(value: number): string {
  if (!Number.isFinite(value)) return "No limit";
  return `₦${value.toLocaleString("en-NG")}`;
}

/**
 * Balance cap for a tier, used by every credit path.
 * Returns `undefined` when uncapped so it can be passed straight to
 * `creditWallet`'s optional `capLimit`.
 */
export function balanceCapFor(
  raw: number | null | undefined,
  accountType?: string | null,
): number | undefined {
  const cap = limitsFor({ tier: raw, accountType }).balanceCap;
  return Number.isFinite(cap) ? cap : undefined;
}

// ── Daily spend measurement ──────────────────────────────────────────────────

/**
 * Debits that PulsePay levies, rather than spending the customer chose to do.
 *
 * A daily transaction limit is a promise about how much the customer may move.
 * Charging our own fees against that allowance quietly shrinks it: a customer
 * who broke a vault would find their remaining daily headroom reduced by our
 * penalty, and a card maintenance fee could contribute to a "daily limit
 * reached" error on a transfer the customer had every right to make.
 *
 * These rows still appear on the statement and still move the balance. They
 * simply do not consume the customer's allowance.
 */
export const PLATFORM_FEE_TYPES = [
  "vault_break_penalty",
  "card_maintenance_fee",
  "card_issuance_fee",
  "card_failed_txn_fee",
  "card_fee_recovery",
  "kyc_lookup_fee",
] as const;

/**
 * Movements between two balances the same customer already owns.
 *
 * A daily transaction limit is a promise about how much money the customer may
 * MOVE — out, to somebody else. Putting naira into their own vault does not move
 * it anywhere: it is still theirs, still on PulsePay, and comes straight back out
 * when they withdraw.
 *
 * `vault_deposit` was counted as spend and never checked against the limit, which
 * is the worst of both: saving quietly shrank the headroom available for real
 * payments, while the deposit itself could be any size. Excluding it settles the
 * inconsistency in the direction that is actually correct, and can only widen a
 * customer's allowance — it cannot cause a refusal that did not happen before.
 *
 * `card_funding` is deliberately NOT here. Money on a card is spendable at any
 * merchant in the world without passing through PulsePay again, so it leaves our
 * view and must count.
 *
 * `card_withdrawal_reversal` IS here, and is the opposite case. It is the issuer taking
 * back a withdrawal it had confirmed, so the debit undoes a credit the customer never
 * asked for and never got to keep. Counting it as spend would consume the customer's own
 * daily allowance because of a provider's reversal — charging them, in headroom, for
 * somebody else's mistake.
 */
export const INTERNAL_MOVEMENT_TYPES = ["vault_deposit", "card_withdrawal_reversal"] as const;

/**
 * Rows that count against a wallet's daily SPEND.
 *
 * An internal PulsePay→PulsePay transfer is written as a double entry where
 * BOTH legs carry `fromWalletId = sender`. Summing on `fromWalletId` alone
 * therefore counted every P2P transfer twice against the sender and never once
 * against the recipient. Excluding the `transfer_in` leg fixes both halves.
 *
 * Expressed via `type` rather than `direction` so it is also correct for rows
 * written before `direction` was populated — no backfill required. This mirrors
 * `DatabaseStorage.walletStatementScope`, which established the convention.
 */
export function dailySpendScope(walletId: number, since: Date) {
  return and(
    eq(transactions.fromWalletId, walletId),
    ne(transactions.type, "transfer_in"),
    notInArray(transactions.type, [...PLATFORM_FEE_TYPES, ...INTERNAL_MOVEMENT_TYPES]),
    eq(transactions.status, "completed"),
    gte(transactions.createdAt, since),
  );
}

export function rolling24hStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - 24 * 60 * 60 * 1000);
}

type Executor = Pick<typeof db, "select">;

/** Total spent by a wallet in the rolling 24-hour window. */
export async function sumDailySpend(
  exec: Executor,
  walletId: number,
  now: Date = new Date(),
): Promise<number> {
  const [row] = await exec
    .select({ total: sql<string>`coalesce(sum(${transactions.amount}), '0')` })
    .from(transactions)
    .where(dailySpendScope(walletId, rolling24hStart(now)));
  const parsed = parseFloat(row?.total ?? "0");
  return Number.isFinite(parsed) ? parsed : 0;
}

// ── Decision ────────────────────────────────────────────────────────────────

export interface SpendRejection {
  code:
    | "KYC_PER_TRANSACTION_LIMIT_EXCEEDED"
    | "KYC_DAILY_LIMIT_EXCEEDED"
    | "CBN_REACTIVATION_LIMIT"
    /** Outgoing money is restricted after repeated wrong PIN entries. */
    | "TRANSFERS_RESTRICTED"
    /** A cool-off hold is in force after a sensitive credential change. */
    | "TRANSFER_HOLD_ACTIVE"
    /** Too many payments in the last hour. */
    | "VELOCITY_HOURLY_COUNT_EXCEEDED"
    /** Too much money in the last hour. */
    | "VELOCITY_HOURLY_AMOUNT_EXCEEDED"
    /** Too many payments in the rolling day. */
    | "VELOCITY_DAILY_COUNT_EXCEEDED";
  message: string;
  limit: number;
  remaining?: number;
  /** When the restriction lifts, for the codes that expire. */
  retryAt?: Date;
}

export interface SpendContext {
  tier: KycTier;
  /** Absent or INDIVIDUAL means tier limits apply. */
  accountType?: string | null;
  amount: number;
  /** Total already spent in the rolling 24h window. */
  spent: number;
  /** users.reactivationLimitUntil, if set. */
  reactivationLimitUntil?: Date | null;
  /**
   * users.accountLockedUntil — the money-out restriction set by four wrong PINs.
   *
   * Surfaced to callers as `transfersRestrictedUntil`, which is what it means: it
   * has never blocked sign-in, only debits. See the note on
   * `SpendRejection.TRANSFERS_RESTRICTED`.
   */
  transfersRestrictedUntil?: Date | null;
  /** Set by an administrator; has no expiry. */
  isManuallyLocked?: boolean | null;
  /** users.transferHoldUntil / transferHoldReason — the credential-change cool-off. */
  transferHoldUntil?: Date | null;
  transferHoldReason?: string | null;
  /** Payments made in the last hour, and their total. Omit to skip velocity checks. */
  hourly?: { count: number; amount: number };
  /** Payments made in the rolling 24h window. Omit to skip the daily count cap. */
  dailyCount?: number;
  now?: Date;
}

// ── Velocity ─────────────────────────────────────────────────────────────────

/**
 * Frequency and short-window volume caps, per tier.
 *
 * The tier ceilings above answer "how much" over a day. They say nothing about
 * "how fast", and the two are different controls: a Tier 3 customer draining
 * ₦2,000,000 in forty transfers over four minutes is within every existing limit
 * and is the signature of a compromised session, not a customer paying bills.
 *
 * Deliberately generous relative to real behaviour. The purpose is to bound the
 * damage from an automated drain, not to police a busy afternoon — a cap a real
 * customer meets is a cap that generates support tickets and pressure to raise it.
 */
export interface VelocityLimits {
  /** Payments allowed in any rolling hour. */
  hourlyCount: number;
  /** Naira allowed out in any rolling hour. */
  hourlyAmount: number;
  /** Payments allowed in any rolling 24 hours. */
  dailyCount: number;
}

export const TIER_VELOCITY: Record<KycTier, VelocityLimits> = {
  // Tier 0 can move ₦3,000 a day in total, so the count is what matters here.
  0: { hourlyCount: 5, hourlyAmount: 3_000, dailyCount: 10 },
  1: { hourlyCount: 10, hourlyAmount: 50_000, dailyCount: 30 },
  2: { hourlyCount: 15, hourlyAmount: 100_000, dailyCount: 50 },
  3: { hourlyCount: 25, hourlyAmount: 1_000_000, dailyCount: 100 },
};

/**
 * Business velocity.
 *
 * A verified business has no AMOUNT ceiling — that is the point of the account
 * type — but it does get frequency caps, because "unlimited" was always about
 * transaction size, and an unbounded rate is a compromised integration draining a
 * corporate wallet. Set well above any plausible manual use.
 */
export const BUSINESS_VELOCITY: VelocityLimits = {
  hourlyCount: 200,
  hourlyAmount: UNLIMITED,
  dailyCount: 1_000,
};

export function velocityFor(input: { tier: KycTier; accountType?: string | null }): VelocityLimits {
  if (normalizeAccountType(input.accountType) === "BUSINESS") return BUSINESS_VELOCITY;
  return TIER_VELOCITY[input.tier];
}

/** Start of the rolling one-hour velocity window. */
export function rolling1hStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - 60 * 60 * 1000);
}

/** Count and total of a wallet's payments in a window, using the same scope as spend. */
export async function measureVelocity(
  exec: Executor,
  walletId: number,
  since: Date,
): Promise<{ count: number; amount: number }> {
  const [row] = await exec
    .select({
      count: sql<string>`count(*)`,
      total: sql<string>`coalesce(sum(${transactions.amount}), '0')`,
    })
    .from(transactions)
    .where(dailySpendScope(walletId, since));
  const count = Number.parseInt(row?.count ?? "0", 10);
  const amount = Number.parseFloat(row?.total ?? "0");
  return {
    count: Number.isFinite(count) ? count : 0,
    amount: Number.isFinite(amount) ? amount : 0,
  };
}

/**
 * Pure limit decision. No I/O, so the same logic can run in the pre-flight
 * middleware AND again inside the debit transaction without any risk of the
 * two disagreeing.
 *
 * Returns `null` when the spend is allowed.
 */
export function evaluateSpend(ctx: SpendContext): SpendRejection | null {
  const now = ctx.now ?? new Date();
  const limits = limitsFor({ tier: ctx.tier, accountType: ctx.accountType });
  const isBusiness = normalizeAccountType(ctx.accountType) === "BUSINESS";

  /*
   * Restrictions are evaluated BEFORE the amount ceilings, and in this order,
   * because they are categorical rather than quantitative: while one is in force
   * the answer is no regardless of the amount, and telling a restricted customer
   * their daily limit would be answering a question they did not ask.
   *
   * All four live here rather than in their own middleware for one reason: this
   * function is the only limit logic that runs BOTH in pre-flight middleware and
   * again inside the debit transaction. A restriction checked anywhere else can be
   * outrun by a request that was already past the check when it was applied, and
   * can be forgotten by the next money route somebody adds.
   */

  // ── 1. PIN restriction (four wrong PINs → 24 hours) ─────────────────────────
  if (ctx.isManuallyLocked) {
    return {
      code: "TRANSFERS_RESTRICTED",
      limit: 0,
      message: "Outgoing transactions are restricted on this account. Please contact support.",
    };
  }
  if (ctx.transfersRestrictedUntil && ctx.transfersRestrictedUntil > now) {
    const hours = Math.max(1, Math.ceil((ctx.transfersRestrictedUntil.getTime() - now.getTime()) / 3_600_000));
    return {
      code: "TRANSFERS_RESTRICTED",
      limit: 0,
      retryAt: ctx.transfersRestrictedUntil,
      message:
        `For your security, money-out transactions are paused for ${hours} more hour${hours === 1 ? "" : "s"} ` +
        `after too many incorrect PIN attempts. You can still sign in, check your balance and view your history.`,
    };
  }

  // ── 2. Cool-off hold after a sensitive credential change ────────────────────
  const hold = evaluateTransferHold(
    { transferHoldUntil: ctx.transferHoldUntil ?? null, transferHoldReason: ctx.transferHoldReason ?? null },
    now,
  );
  if (hold.held) {
    return {
      code: "TRANSFER_HOLD_ACTIVE",
      limit: 0,
      retryAt: hold.until ?? undefined,
      message: hold.message!,
    };
  }

  // ── 3. Velocity ─────────────────────────────────────────────────────────────
  const velocity = velocityFor({ tier: ctx.tier, accountType: ctx.accountType });
  if (ctx.hourly) {
    if (ctx.hourly.count >= velocity.hourlyCount) {
      return {
        code: "VELOCITY_HOURLY_COUNT_EXCEEDED",
        limit: velocity.hourlyCount,
        remaining: 0,
        message:
          `You have made ${ctx.hourly.count} payments in the last hour, which is the most we allow. ` +
          `Please try again a little later.`,
      };
    }
    if (
      Number.isFinite(velocity.hourlyAmount) &&
      ctx.hourly.amount + ctx.amount > velocity.hourlyAmount
    ) {
      const remaining = Math.max(0, velocity.hourlyAmount - ctx.hourly.amount);
      return {
        code: "VELOCITY_HOURLY_AMOUNT_EXCEEDED",
        limit: velocity.hourlyAmount,
        remaining,
        message:
          `You can move up to ${formatLimit(velocity.hourlyAmount)} per hour. ` +
          `You have ${formatLimit(remaining)} left in this hour.`,
      };
    }
  }
  if (ctx.dailyCount !== undefined && ctx.dailyCount >= velocity.dailyCount) {
    return {
      code: "VELOCITY_DAILY_COUNT_EXCEEDED",
      limit: velocity.dailyCount,
      remaining: 0,
      message:
        `You have reached the maximum of ${velocity.dailyCount} payments in 24 hours. ` +
        `Please try again tomorrow.`,
    };
  }

  const inReactivationWindow =
    !!ctx.reactivationLimitUntil && ctx.reactivationLimitUntil > now;

  // The CBN device-change ceiling overrides the tier only where it is stricter.
  const perTransaction = inReactivationWindow
    ? Math.min(limits.perTransaction, CBN_REACTIVATION_DAILY_LIMIT)
    : limits.perTransaction;
  const daily = inReactivationWindow
    ? Math.min(limits.daily, CBN_REACTIVATION_DAILY_LIMIT)
    : limits.daily;

  if (ctx.amount > perTransaction) {
    if (inReactivationWindow && perTransaction === CBN_REACTIVATION_DAILY_LIMIT) {
      return {
        code: "CBN_REACTIVATION_LIMIT",
        limit: perTransaction,
        message:
          `A ${formatLimit(CBN_REACTIVATION_DAILY_LIMIT)} per-transaction limit applies to your ` +
          `account for 24 hours after switching devices, as required by CBN regulations.`,
      };
    }
    return {
      code: "KYC_PER_TRANSACTION_LIMIT_EXCEEDED",
      limit: perTransaction,
      message:
        `The most you can send in a single transaction is ${formatLimit(perTransaction)}. ` +
        // A business account has no tier to upgrade to, so pointing one at KYC
        // would send it somewhere that cannot help.
        (isBusiness
          ? `Please split this into smaller transactions.`
          : ctx.tier < 3
            ? `Complete Tier ${ctx.tier + 1} verification to raise this limit.`
            : `Please split this into smaller transactions.`),
    };
  }

  if (ctx.spent + ctx.amount > daily) {
    const remaining = Math.max(0, daily - ctx.spent);
    return {
      code: inReactivationWindow && daily === CBN_REACTIVATION_DAILY_LIMIT
        ? "CBN_REACTIVATION_LIMIT"
        : "KYC_DAILY_LIMIT_EXCEEDED",
      limit: daily,
      remaining,
      message:
        `Daily transaction limit of ${formatLimit(daily)} reached. ` +
        `You have ${formatLimit(remaining)} remaining today.` +
        (!inReactivationWindow && !isBusiness && ctx.tier < 3
          ? ` Complete Tier ${ctx.tier + 1} verification to increase your limits.`
          : ""),
    };
  }

  return null;
}

// ── Race-safe enforcement ───────────────────────────────────────────────────

/**
 * Thrown by `assertSpendWithinLimits` when a debit would breach a limit.
 * Carries the HTTP-shaped rejection so route handlers can surface it verbatim.
 */
export class LimitExceededError extends Error {
  readonly rejection: SpendRejection;
  constructor(rejection: SpendRejection) {
    super(rejection.message);
    this.name = "LimitExceededError";
    this.rejection = rejection;
  }
}

/**
 * Serialize all spend decisions for one user for the remainder of the
 * transaction.
 *
 * Every limit check in this codebase used to be a pre-flight read in
 * middleware, committed long before the debit ran. N concurrent requests each
 * read the same "spent so far" value, each concluded there was room, and all N
 * went through — a Tier 1 user could move arbitrarily more than ₦50,000 by
 * firing parallel requests. Holding a per-user advisory lock for the duration
 * of the debit transaction makes the check-then-debit sequence atomic.
 *
 * Namespaced with a `spend:` prefix so it cannot collide with the identity
 * session lock, which keys on the bare userId.
 */
export async function lockUserSpend(tx: any, userId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`spend:${userId}`}))`);
}

/**
 * Authoritative limit check. MUST be called inside the same transaction that
 * performs the debit, after `lockUserSpend`.
 *
 * Throws `LimitExceededError` if the debit is not permitted. Any other failure
 * propagates and rolls the transaction back — the check fails CLOSED, because a
 * limit that cannot be verified must never let money move.
 */
export async function assertSpendWithinLimits(
  tx: any,
  opts: { userId: string; walletId: number; amount: number; now?: Date },
): Promise<void> {
  await lockUserSpend(tx, opts.userId);

  const [userRow] = await tx
    .select({
      kycTier: users.kycTier,
      accountType: users.accountType,
      reactivationLimitUntil: users.reactivationLimitUntil,
      // Every restriction is re-read HERE, inside the transaction that moves the
      // money. A hold or a PIN restriction applied while a payment was in flight
      // must still stop it, and only a read under the advisory lock can guarantee
      // that.
      accountLockedUntil: users.accountLockedUntil,
      isManuallyLocked: users.isManuallyLocked,
      transferHoldUntil: users.transferHoldUntil,
      transferHoldReason: users.transferHoldReason,
    })
    .from(users)
    .where(eq(users.id, opts.userId));

  const spent = await sumDailySpend(tx, opts.walletId, opts.now);
  const hourly = await measureVelocity(tx, opts.walletId, rolling1hStart(opts.now));
  const daily = await measureVelocity(tx, opts.walletId, rolling24hStart(opts.now));

  const rejection = evaluateSpend({
    tier: normalizeTier(userRow?.kycTier),
    // Read inside the transaction, like the tier: a business downgrade must take
    // effect on the very next payment, not whenever a cache happens to expire.
    accountType: userRow?.accountType ?? null,
    amount: opts.amount,
    spent,
    reactivationLimitUntil: userRow?.reactivationLimitUntil ?? null,
    transfersRestrictedUntil: userRow?.accountLockedUntil ?? null,
    isManuallyLocked: userRow?.isManuallyLocked ?? null,
    transferHoldUntil: userRow?.transferHoldUntil ?? null,
    transferHoldReason: userRow?.transferHoldReason ?? null,
    hourly,
    dailyCount: daily.count,
    now: opts.now,
  });

  if (rejection) throw new LimitExceededError(rejection);
}

/**
 * Resolve the balance cap that applies to a wallet's owner, for passing to
 * `creditWallet({ capLimit })`. Returns `undefined` when uncapped.
 */
export async function balanceCapForWallet(
  exec: Executor,
  walletId: number,
): Promise<number | undefined> {
  const [row] = await exec
    .select({ kycTier: users.kycTier, accountType: users.accountType })
    .from(wallets)
    .innerJoin(users, eq(users.id, wallets.userId))
    .where(eq(wallets.id, walletId));
  return balanceCapFor(row?.kycTier, row?.accountType);
}
