import { sql, and, eq, gte, inArray, ne, notInArray } from "drizzle-orm";
import { cardSettings, transactions, users, wallets } from "@workspace/db";
import { db } from "./db";
import { evaluateTransferHold } from "./transferHold";
import { PND_CUSTOMER_MESSAGE } from "./pnd";
import { parseRestriction, spendRejectionFor } from "./security/policy";

export const UNLIMITED = Number.POSITIVE_INFINITY;

export type KycTier = 0 | 1 | 2 | 3;

export interface TierLimits {
  readonly label: string;
  readonly perTransaction: number;
  readonly daily: number;
  readonly balanceCap: number;
}

export const TIER_LIMITS: Readonly<Record<KycTier, TierLimits>> = {
  0: { label: "Basic",       perTransaction: 3_000,     daily: 3_000,     balanceCap: 20_000 },
  1: { label: "Standard",    perTransaction: 50_000,    daily: 50_000,    balanceCap: 300_000 },
  2: { label: "Pro",         perTransaction: 100_000,   daily: 200_000,   balanceCap: 500_000 },
  3: { label: "Premium",     perTransaction: 2_000_000, daily: 2_000_000, balanceCap: 5_000_000 },
} as const;

export const REGULATORY_TIER_CEILINGS: Readonly<
  Record<KycTier, { perTransaction: number; daily: number }>
> = {
  0: { perTransaction: 3_000, daily: 3_000 },
  1: { perTransaction: 50_000, daily: 50_000 },
  2: { perTransaction: 100_000, daily: 200_000 },
  3: { perTransaction: 5_000_000, daily: 5_000_000 },
} as const;

export function tierLimitSettingKey(tier: KycTier, cap: "per_txn" | "daily"): string {
  return `tier_${tier}_${cap}_limit_ngn`;
}

export const TIER_LIMIT_SETTING_KEYS: readonly string[] = ([0, 1, 2, 3] as KycTier[]).flatMap(
  (tier) => [tierLimitSettingKey(tier, "per_txn"), tierLimitSettingKey(tier, "daily")],
);

export function validateTierLimit(
  tier: KycTier,
  cap: "perTransaction" | "daily",
  value: number,
): { ok: true; value: number } | { ok: false; reason: string } {
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, reason: "must be a positive amount in naira" };
  }
  const ceiling = REGULATORY_TIER_CEILINGS[tier][cap];
  if (value > ceiling) {
    return {
      ok: false,
      reason:
        `exceeds the regulatory ceiling of ${formatLimit(ceiling)} for Tier ${tier}. ` +
        `This limit cannot be raised from the admin console — it needs a licence change, not a setting.`,
    };
  }
  return { ok: true, value: Math.floor(value) };
}

export function isTierLimitSettingKey(key: string): boolean {
  return TIER_LIMIT_SETTING_KEYS.includes(key);
}

export function validateTierLimitSetting(
  key: string,
  value: unknown,
): { ok: true } | { ok: false; error: string } {
  const match = /^tier_([0-3])_(per_txn|daily)_limit_ngn$/.exec(key);
  if (!match) return { ok: false, error: `"${key}" is not a tier limit setting.` };

  const tier = Number(match[1]) as KycTier;
  const cap = match[2] === "daily" ? ("daily" as const) : ("perTransaction" as const);
  const parsed = Number.parseFloat(String(value).trim());

  const checked = validateTierLimit(tier, cap, parsed);
  if (checked.ok) return { ok: true };
  return {
    ok: false,
    error:
      `Tier ${tier} ${cap === "daily" ? "daily" : "per-transaction"} limit ${checked.reason}` +
      ` (regulatory ceiling: ${formatLimit(REGULATORY_TIER_CEILINGS[tier][cap])}).`,
  };
}

export async function effectiveTierLimits(
  exec: Executor,
  opts?: {
    inTransaction?: boolean;
  },
): Promise<Readonly<Record<KycTier, TierLimits>>> {
  const merged: Record<KycTier, TierLimits> = {
    0: { ...TIER_LIMITS[0] },
    1: { ...TIER_LIMITS[1] },
    2: { ...TIER_LIMITS[2] },
    3: { ...TIER_LIMITS[3] },
  };

  const SAVEPOINT = "pulsepay_tier_limits";
  if (opts?.inTransaction) {
    try {
      await (exec as any).execute(sql.raw(`SAVEPOINT ${SAVEPOINT}`));
    } catch {
      return merged;
    }
  }

  try {
    const rows = await exec
      .select({ key: cardSettings.key, value: cardSettings.value })
      .from(cardSettings)
      .where(inArray(cardSettings.key, [...TIER_LIMIT_SETTING_KEYS]));

    if (opts?.inTransaction) {
      await (exec as any).execute(sql.raw(`RELEASE SAVEPOINT ${SAVEPOINT}`));
    }

    for (const row of rows) {
      const match = /^tier_([0-3])_(per_txn|daily)_limit_ngn$/.exec(row.key);
      if (!match) continue;
      const tier = Number(match[1]) as KycTier;
      const cap = match[2] === "daily" ? ("daily" as const) : ("perTransaction" as const);
      const parsed = Number.parseFloat(row.value);
      const checked = validateTierLimit(tier, cap, parsed);
      if (checked.ok) merged[tier] = { ...merged[tier], [cap]: checked.value };
      else {
        console.error(
          `[Limits] ignoring configured ${row.key}="${row.value}" — ${checked.reason}`,
        );
      }
    }
  } catch (err) {
    console.error(
      `[Limits] could not read configured tier limits, using defaults: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    if (opts?.inTransaction) {
      await (exec as any)
        .execute(sql.raw(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`))
        .catch(() => {});
    }
  }

  return merged;
}

export type AccountType = "INDIVIDUAL" | "BUSINESS";

export const BUSINESS_LIMITS: TierLimits = {
  label: "Business Account",
  perTransaction: UNLIMITED,
  daily: UNLIMITED,
  balanceCap: UNLIMITED,
} as const;

export function normalizeAccountType(raw: string | null | undefined): AccountType {
  return String(raw ?? "").toUpperCase() === "BUSINESS" ? "BUSINESS" : "INDIVIDUAL";
}

export function limitsFor(input: {
  tier: number | null | undefined;
  accountType?: string | null;
  configured?: Readonly<Record<KycTier, TierLimits>>;
  premiumVip?: PremiumVipGrant | null;
}): TierLimits {
  if (normalizeAccountType(input.accountType) === "BUSINESS") return BUSINESS_LIMITS;

  const tier = normalizeTier(input.tier);
  const base = (input.configured ?? TIER_LIMITS)[tier];
  return applyPremiumVip(base, tier, input.premiumVip);
}

export interface PremiumVipGrant {
  dailyNgn?: number | null;
  perTxnNgn?: number | null;
  balanceUncapped?: boolean | null;
}

export function applyPremiumVip(
  base: TierLimits,
  tier: KycTier,
  grant: PremiumVipGrant | null | undefined,
): TierLimits {
  if (!grant || tier !== 3) return base;

  const ceiling = REGULATORY_TIER_CEILINGS[3];
  const raise = (granted: number | null | undefined, current: number, cap: number): number => {
    const value = Number(granted);
    if (!Number.isFinite(value) || value <= 0) return current;
    return Math.max(current, Math.min(value, cap));
  };

  const daily = raise(grant.dailyNgn, base.daily, ceiling.daily);
  const perTransaction = raise(grant.perTxnNgn, base.perTransaction, ceiling.perTransaction);
  const balanceCap = grant.balanceUncapped ? UNLIMITED : base.balanceCap;

  if (daily === base.daily && perTransaction === base.perTransaction && balanceCap === base.balanceCap) {
    return base;
  }

  return { label: ACCOUNT_UPGRADE_LABEL, perTransaction, daily, balanceCap };
}

export const ACCOUNT_UPGRADE_LABEL = "Ultimate";

export const PREMIUM_VIP_LABEL = ACCOUNT_UPGRADE_LABEL;

export const MIN_TIER_FOR_UPGRADE = 3;

export const PREMIUM_VIP_GRANT = {
  dailyNgn: REGULATORY_TIER_CEILINGS[3].daily,
  perTxnNgn: REGULATORY_TIER_CEILINGS[3].perTransaction,
  balanceUncapped: true,
} as const;

export function premiumVipGrantFrom(row: {
  premiumVipDailyNgn?: string | number | null;
  premiumVipPerTxnNgn?: string | number | null;
  premiumVipBalanceUncapped?: boolean | null;
}): PremiumVipGrant | null {
  const daily = row.premiumVipDailyNgn === null || row.premiumVipDailyNgn === undefined
    ? null
    : Number(row.premiumVipDailyNgn);
  const perTxn = row.premiumVipPerTxnNgn === null || row.premiumVipPerTxnNgn === undefined
    ? null
    : Number(row.premiumVipPerTxnNgn);
  const uncapped = row.premiumVipBalanceUncapped === true;
  if (daily === null && perTxn === null && !uncapped) return null;
  return { dailyNgn: daily, perTxnNgn: perTxn, balanceUncapped: uncapped };
}

export function effectiveLimitsPayload(row: {
  kycTier?: number | null;
  accountType?: string | null;
  premiumVipDailyNgn?: string | number | null;
  premiumVipPerTxnNgn?: string | number | null;
  premiumVipBalanceUncapped?: boolean | null;
  reactivationLimitUntil?: Date | string | null;
  restrictedLimitReason?: string | null;
}, now: Date = new Date()): {
  label: string;
  perTransaction: number;
  daily: number;
  balanceCap: number | null;
  /** The CBN ₦20,000 / 24-hour cap, while it applies; the same value evaluateSpend enforces. */
  reducedLimit: null | { amount: number; until: string; reason: "NEW_DEVICE" | "PHONE_CHANGE"; message: string };
} {
  const effective = limitsFor({
    tier: row.kycTier,
    accountType: row.accountType,
    premiumVip: premiumVipGrantFrom(row),
  });
  const until = row.reactivationLimitUntil ? new Date(row.reactivationLimitUntil) : null;
  const capActive = !!until && until > now;
  const reason = row.restrictedLimitReason === "PHONE_CHANGE" ? "PHONE_CHANGE" : "NEW_DEVICE";
  return {
    label: effective.label,
    perTransaction: capActive ? Math.min(effective.perTransaction, CBN_REACTIVATION_DAILY_LIMIT) : effective.perTransaction,
    daily: capActive ? Math.min(effective.daily, CBN_REACTIVATION_DAILY_LIMIT) : effective.daily,
    balanceCap: Number.isFinite(effective.balanceCap) ? effective.balanceCap : null,
    reducedLimit: capActive
      ? {
          amount: CBN_REACTIVATION_DAILY_LIMIT,
          until: until!.toISOString(),
          reason,
          message:
            (reason === "PHONE_CHANGE" ? "You changed your phone number, so " : "You signed in on a new device, so ") +
            `you can send up to ${formatLimit(CBN_REACTIVATION_DAILY_LIMIT)} in total until ` +
            `${until!.toLocaleString("en-NG", { timeZone: "Africa/Lagos", hour: "numeric", minute: "2-digit", day: "numeric", month: "short" })}. ` +
            (reason === "PHONE_CHANGE"
              ? "This is the CBN's limit for a newly linked device, which PulsePay also applies to a new number to protect you from SIM-swap fraud. "
              : "This is a CBN rule to protect you. ") +
            "Your normal limit comes back automatically.",
        }
      : null,
  };
}

export { CBN_REACTIVATION_DAILY_LIMIT } from "@workspace/nigeria";
import { CBN_REACTIVATION_DAILY_LIMIT } from "@workspace/nigeria";

export function normalizeTier(raw: number | null | undefined): KycTier {
  const n = Math.floor(Number(raw ?? 0));
  if (!Number.isFinite(n) || n < 0) return 0;
  if (n > 3) return 3;
  return n as KycTier;
}

export function getTierLimits(raw: number | null | undefined): TierLimits {
  return TIER_LIMITS[normalizeTier(raw)];
}

export function formatLimit(value: number): string {
  if (!Number.isFinite(value)) return "No limit";
  return `₦${value.toLocaleString("en-NG")}`;
}

export function balanceCapFor(
  raw: number | null | undefined,
  accountType?: string | null,
  premiumVip?: PremiumVipGrant | null,
): number | undefined {
  const cap = limitsFor({ tier: raw, accountType, premiumVip }).balanceCap;
  return Number.isFinite(cap) ? cap : undefined;
}

export const PLATFORM_FEE_TYPES = [
  "vault_break_penalty",
  "card_maintenance_fee",
  "card_issuance_fee",
  "card_failed_txn_fee",
  "card_fee_recovery",
  "card_reversal_recovery",
  "kyc_lookup_fee",
  // A fee on a PulsePay transfer is not a second transfer: it must not eat into the daily limit.
  "p2p_transfer_fee",
] as const;

export const INTERNAL_MOVEMENT_TYPES = ["vault_deposit"] as const;

export function dailySpendScope(walletId: number, since: Date) {
  return and(
    eq(transactions.fromWalletId, walletId),
    ne(transactions.type, "transfer_in"),
    notInArray(transactions.type, [...PLATFORM_FEE_TYPES, ...INTERNAL_MOVEMENT_TYPES]),
    inArray(transactions.status, [...SPEND_COUNTED_STATUSES]),
    gte(transactions.createdAt, since),
  );
}

/**
 * Statuses counted as spent. Pending transfers and processing bills have already left
 * the wallet, so they count; failed/refunded/cancelled/abandoned rows do not.
 */
export const SPEND_COUNTED_STATUSES = ["completed", "pending", "processing"] as const;

export function rolling24hStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - 24 * 60 * 60 * 1000);
}

type Executor = Pick<typeof db, "select">;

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

export interface SpendRejection {
  code:
    | "KYC_PER_TRANSACTION_LIMIT_EXCEEDED"
    | "KYC_DAILY_LIMIT_EXCEEDED"
    | "CBN_REACTIVATION_LIMIT"
    | "TRANSFERS_RESTRICTED"
    | "TRANSFER_HOLD_ACTIVE"
    | "VELOCITY_HOURLY_COUNT_EXCEEDED"
    | "VELOCITY_HOURLY_AMOUNT_EXCEEDED"
    | "VELOCITY_DAILY_COUNT_EXCEEDED"
    | "ACCOUNT_PND"
    | "SERVICE_DISABLED"
    | "EMERGENCY_LOCK_ACTIVE";
  message: string;
  limit: number;
  remaining?: number;
  retryAt?: Date;
}

export interface SpendContext {
  tier: KycTier;
  accountType?: string | null;
  premiumVip?: PremiumVipGrant | null;
  amount: number;
  spent: number;
  reactivationLimitUntil?: Date | null;
  transfersRestrictedUntil?: Date | null;
  isManuallyLocked?: boolean | null;
  transferHoldUntil?: Date | null;
  transferHoldReason?: string | null;
  pndRestrictedAt?: Date | null;
  /** Duress / Emergency Lock (security/). Checked before everything else. */
  securityRestriction?: string | null;
  hourly?: { count: number; amount: number };
  dailyCount?: number;
  configured?: Readonly<Record<KycTier, TierLimits>>;
  now?: Date;
}

export interface VelocityLimits {
  hourlyCount: number;
  hourlyAmount: number;
  dailyCount: number;
}

export const TIER_VELOCITY: Record<KycTier, VelocityLimits> = {
  0: { hourlyCount: 5, hourlyAmount: 3_000, dailyCount: 10 },
  1: { hourlyCount: 10, hourlyAmount: 50_000, dailyCount: 30 },
  2: { hourlyCount: 15, hourlyAmount: 100_000, dailyCount: 50 },
  3: { hourlyCount: 25, hourlyAmount: 1_000_000, dailyCount: 100 },
};

export const BUSINESS_VELOCITY: VelocityLimits = {
  hourlyCount: 200,
  hourlyAmount: UNLIMITED,
  dailyCount: 1_000,
};

export function premiumVipVelocity(base: VelocityLimits, grant: PremiumVipGrant | null | undefined): VelocityLimits {
  if (!grant) return base;
  const daily = Number(grant.dailyNgn);
  if (!Number.isFinite(daily) || daily <= base.hourlyAmount) return base;
  return {
    ...base,
    hourlyAmount: Math.min(daily, REGULATORY_TIER_CEILINGS[3].daily),
  };
}

export function velocityFor(input: {
  tier: KycTier;
  accountType?: string | null;
  premiumVip?: PremiumVipGrant | null;
}): VelocityLimits {
  if (normalizeAccountType(input.accountType) === "BUSINESS") return BUSINESS_VELOCITY;
  if (input.tier === 3 && input.premiumVip) {
    return premiumVipVelocity(TIER_VELOCITY[3], input.premiumVip);
  }
  return TIER_VELOCITY[input.tier];
}

export function rolling1hStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - 60 * 60 * 1000);
}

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

export function evaluateSpend(ctx: SpendContext): SpendRejection | null {
  const now = ctx.now ?? new Date();
  const limits = limitsFor({
    tier: ctx.tier,
    accountType: ctx.accountType,
    configured: ctx.configured,
    premiumVip: ctx.premiumVip,
  });
  const isBusiness = normalizeAccountType(ctx.accountType) === "BUSINESS";

  const security = parseRestriction(ctx.securityRestriction);
  if (security) return spendRejectionFor(security);

  if (ctx.pndRestrictedAt) {
    return {
      code: "ACCOUNT_PND",
      limit: 0,
      message: PND_CUSTOMER_MESSAGE,
    };
  }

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

  const velocity = velocityFor({
    tier: ctx.tier,
    accountType: ctx.accountType,
    premiumVip: ctx.premiumVip,
  });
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
          `account for 24 hours after a new device (a CBN rule) or a new phone number (the same safeguard). ` +
          `Your normal limit comes back automatically.`,
      };
    }
    return {
      code: "KYC_PER_TRANSACTION_LIMIT_EXCEEDED",
      limit: perTransaction,
      message:
        `The most you can send in a single transaction is ${formatLimit(perTransaction)}. ` +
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
        (inReactivationWindow && daily === CBN_REACTIVATION_DAILY_LIMIT
          ? `For 24 hours after a new device (a CBN rule) or a new phone number (the same safeguard) you can send up to ${formatLimit(daily)} in total. `
          : `Daily transaction limit of ${formatLimit(daily)} reached. `) +
        `You have ${formatLimit(remaining)} remaining today.` +
        (!inReactivationWindow && !isBusiness && ctx.tier < 3
          ? ` Complete Tier ${ctx.tier + 1} verification to increase your limits.`
          : ""),
    };
  }

  return null;
}

export class LimitExceededError extends Error {
  readonly rejection: SpendRejection;
  constructor(rejection: SpendRejection) {
    super(rejection.message);
    this.name = "LimitExceededError";
    this.rejection = rejection;
  }
}

export async function lockUserSpend(tx: any, userId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`spend:${userId}`}))`);
}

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
      accountLockedUntil: users.accountLockedUntil,
      isManuallyLocked: users.isManuallyLocked,
      transferHoldUntil: users.transferHoldUntil,
      transferHoldReason: users.transferHoldReason,
      pndRestrictedAt: users.pndRestrictedAt,
      securityRestriction: users.securityRestriction,
      premiumVipDailyNgn: users.premiumVipDailyNgn,
      premiumVipPerTxnNgn: users.premiumVipPerTxnNgn,
      premiumVipBalanceUncapped: users.premiumVipBalanceUncapped,
    })
    .from(users)
    .where(eq(users.id, opts.userId));

  const spent = await sumDailySpend(tx, opts.walletId, opts.now);
  const hourly = await measureVelocity(tx, opts.walletId, rolling1hStart(opts.now));
  const daily = await measureVelocity(tx, opts.walletId, rolling24hStart(opts.now));
  const configured = await effectiveTierLimits(tx, { inTransaction: true });

  const rejection = evaluateSpend({
    tier: normalizeTier(userRow?.kycTier),
    accountType: userRow?.accountType ?? null,
    amount: opts.amount,
    spent,
    reactivationLimitUntil: userRow?.reactivationLimitUntil ?? null,
    transfersRestrictedUntil: userRow?.accountLockedUntil ?? null,
    isManuallyLocked: userRow?.isManuallyLocked ?? null,
    transferHoldUntil: userRow?.transferHoldUntil ?? null,
    transferHoldReason: userRow?.transferHoldReason ?? null,
    pndRestrictedAt: userRow?.pndRestrictedAt ?? null,
    securityRestriction: userRow?.securityRestriction ?? null,
    premiumVip: userRow ? premiumVipGrantFrom(userRow) : null,
    hourly,
    dailyCount: daily.count,
    configured,
    now: opts.now,
  });

  if (rejection) throw new LimitExceededError(rejection);
}

export async function balanceCapForWallet(
  exec: Executor,
  walletId: number,
): Promise<number | undefined> {
  const [row] = await exec
    .select({
      kycTier: users.kycTier,
      accountType: users.accountType,
      premiumVipDailyNgn: users.premiumVipDailyNgn,
      premiumVipPerTxnNgn: users.premiumVipPerTxnNgn,
      premiumVipBalanceUncapped: users.premiumVipBalanceUncapped,
    })
    .from(wallets)
    .innerJoin(users, eq(users.id, wallets.userId))
    .where(eq(wallets.id, walletId));
  return balanceCapFor(
    row?.kycTier,
    row?.accountType,
    row ? premiumVipGrantFrom(row) : null,
  );
}
