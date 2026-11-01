/**
 * Referral codes, milestone checks and cash rewards.
 *
 * A referral pays a cash reward (₦500 by default) to both the referrer and the referee. Earning and
 * paying are separate states: on the milestone the referral becomes `earned` with the amount frozen
 * onto the row, and money moves only when an operator approves it or `referral_auto_payout` is on.
 * The free-transfer-token feature still exists but this path no longer mints tokens.
 *
 * Lifecycle: pending -> earned -> paid, or earned/pending -> rejected. `completed` is a legacy
 * terminal status (see STATUS_LEGACY_SETTLED).
 *
 * The milestone needs both parties BVN-verified and a completed wallet credit of at least
 * `referral_funding_threshold_ngn` (default ₦1,000) on the referee, so unfunded account farms earn
 * nothing. Self-referral is refused, each referee has one referral (unique index), the amount comes
 * from bank_controls rather than client input, payout locks the row so it pays once, and a naira
 * budget cap bounds total spend.
 */

import { db } from "./db";
import { referrals, wallets } from "@workspace/db";
import { users } from "@workspace/db";
import { eq, and, sql } from "drizzle-orm";
import { storage, type DbTransaction } from "./storage";
import { addKobo, fromKobo, koboToNumber, subKobo, toKobo } from "./money";
import {
  getControlBool,
  getControlNumber,
  REFERRAL_CASH_BUDGET_CAP_NGN_DEFAULT,
  REFERRAL_CASH_REWARD_NGN_DEFAULT,
  REFERRAL_FUNDING_THRESHOLD_NGN_DEFAULT,
} from "./controls";

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/1/I/O (ambiguous)

/**
 * Unwrap a raw `db.execute` / `tx.execute` result into its rows.
 *
 * `execute` returns a driver result object, not an array, and the shape differs between
 * node-postgres (`{ rows: [...] }`) and PGlite. Indexing it directly yields `undefined`.
 */
function rowsOf(result: unknown): any[] {
  if (Array.isArray(result)) return result;
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? rows : [];
}

export const STATUS_PENDING = "pending";
export const STATUS_EARNED = "earned";
export const STATUS_PAID = "paid";
export const STATUS_REJECTED = "rejected";

/**
 * The old terminal status, for referrals settled with free-transfer tokens before cash rewards
 * existed. These are not migrated to `earned`, which would owe each one cash that was never
 * promised. The engine never writes this status.
 */
export const STATUS_LEGACY_SETTLED = "completed";

/** Statuses that represent a finished referral, with nothing further owed. */
export const TERMINAL_STATUSES = [STATUS_PAID, STATUS_REJECTED, STATUS_LEGACY_SETTLED] as const;

export const REFERRAL_STATUSES = [
  STATUS_PENDING,
  STATUS_EARNED,
  STATUS_PAID,
  STATUS_REJECTED,
  STATUS_LEGACY_SETTLED,
] as const;

export type ReferralStatus = (typeof REFERRAL_STATUSES)[number];

export function isReferralStatus(value: string): value is ReferralStatus {
  return (REFERRAL_STATUSES as readonly string[]).includes(value);
}

/**
 * The ledger `type` for a referral payout. It must not be "credit"/"funding"/"topup", which
 * checkAndProcessMilestone counts as qualifying funding, or a bonus could qualify another referral.
 */
export const REFERRAL_LEDGER_TYPE = "referral_bonus";

/**
 * Generate a unique 8-character referral code.
 * Format: "PP" + 6 random uppercase alphanumeric chars  (e.g. "PP7X9K2M")
 */
export async function generateUniqueReferralCode(): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    let suffix = "";
    for (let i = 0; i < 6; i++) {
      suffix += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    const code = "PP" + suffix;

    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.referralCode, code));

    if (!existing) return code;
  }
  // Fallback with timestamp entropy.
  return "PP" + Date.now().toString(36).toUpperCase().slice(-6);
}

/**
 * Return this user's referral code, minting one if the account has none.
 *
 * Signup is the only other place a code is issued, so older, admin-created, seeded and OIDC accounts
 * can have `referral_code = NULL`. The UPDATE is conditional on `referral_code IS NULL` so concurrent
 * requests cannot hand out two codes for one account; the loser re-reads the winner's code. A unique
 * index collision with another user's code is retried.
 */
export async function ensureReferralCode(userId: string): Promise<string | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [row] = await db
      .select({ referralCode: users.referralCode })
      .from(users)
      .where(eq(users.id, userId));

    // No such user; the route 404s.
    if (!row) return null;
    if (row.referralCode) return row.referralCode;

    const candidate = await generateUniqueReferralCode();
    try {
      const updated = rowsOf(
        await db.execute(sql`
          UPDATE users
             SET referral_code = ${candidate}
           WHERE id = ${userId}
             AND referral_code IS NULL
          RETURNING referral_code
        `),
      );
      if (updated.length > 0) {
        const issued = updated[0].referral_code ?? updated[0].referralCode ?? candidate;
        console.log(`[Referral] Issued code ${issued} to existing user ${userId}`);
        return issued;
      }
      // Zero rows: another request won the race. Loop re-reads its code.
    } catch (err: any) {
      // Unique-index collision on the code: retry. Anything else is a real fault and must not
      // become a null, which the UI would show as "no code".
      const isUniqueViolation = err?.code === "23505";
      if (!isUniqueViolation) throw err;
    }
  }
  // Return null rather than invent a code that may already belong to somebody else.
  console.error(`[Referral] Could not issue a referral code for ${userId} after 5 attempts`);
  return null;
}

/**
 * Register a referral relationship if the referral code is valid and the
 * referee hasn't already been referred.
 *
 * @param refereeId      - userId of the newly-signed-up user
 * @param referralCode   - the code they entered at signup
 */
export async function registerReferral(refereeId: string, referralCode: string): Promise<void> {
  try {
    const code = referralCode.trim().toUpperCase();

    const [referrer] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.referralCode, code));

    if (!referrer) {
      console.log(`[Referral] Code "${code}" not found — ignoring`);
      return;
    }

    if (referrer.id === refereeId) {
      console.log(`[Referral] Self-referral attempt by ${refereeId} — ignored`);
      return;
    }

    // The UNIQUE constraint on referee_id prevents duplicates.
    await db.insert(referrals).values({
      referrerId: referrer.id,
      refereeId,
      status: STATUS_PENDING,
    }).onConflictDoNothing();

    console.log(`[Referral] Logged: referrer=${referrer.id} → referee=${refereeId}`);
  } catch (err: any) {
    // Non-fatal: a referral logging failure must not block signup.
    console.error("[Referral] registerReferral error:", err.message);
  }
}

type Executor = Parameters<typeof getControlNumber>[1];

/** The cash reward per side, in naira. Server-side only, never from a request. */
export async function getReferralRewardNgn(exec?: Executor): Promise<number> {
  const value = await getControlNumber("referral_cash_reward_ngn", exec);
  return Number.isFinite(value) && value >= 0 ? value : REFERRAL_CASH_REWARD_NGN_DEFAULT;
}

/** The minimum completed wallet credit the referee must have, in naira. */
export async function getFundingThresholdNgn(exec?: Executor): Promise<number> {
  const value = await getControlNumber("referral_funding_threshold_ngn", exec);
  return Number.isFinite(value) && value >= 0 ? value : REFERRAL_FUNDING_THRESHOLD_NGN_DEFAULT;
}

/** Whether an earned referral should be paid without waiting for approval. */
export async function isAutoPayoutEnabled(exec?: Executor): Promise<boolean> {
  return await getControlBool("referral_auto_payout", exec);
}

/**
 * Whether the promotion is running at all.
 *
 * Checked in `checkAndProcessMilestone`, so nothing accrues while it is off (referrals stay
 * `pending` and can qualify later), and in `payReferral`, which every payout route goes through.
 * Defaults to on when the control row is absent (see DEFAULTS in controls.ts).
 */
export async function isReferralProgrammeEnabled(exec?: Executor): Promise<boolean> {
  return await getControlBool("referral_enabled", exec);
}

/**
 * Ensure a bank_controls row exists, then read it under a row lock so concurrent payouts cannot
 * both see room in the budget. The INSERT comes first because `SELECT ... FOR UPDATE` on a missing
 * row locks nothing.
 */
async function lockedControlKobo(tx: DbTransaction, key: string, fallbackNgn: number): Promise<number> {
  await tx.execute(sql`
    INSERT INTO bank_controls (key, value, description)
    VALUES (${key}, ${String(fallbackNgn)}, ${`Referral cash rewards — ${key}`})
    ON CONFLICT (key) DO NOTHING
  `);
  const [row] = rowsOf(await tx.execute(sql`
    SELECT value FROM bank_controls WHERE key = ${key} FOR UPDATE
  `));
  const parsed = parseFloat(String(row?.value ?? fallbackNgn));
  return toKobo(Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackNgn);
}

/** Write a naira figure back to a (already locked) bank_controls counter. */
async function setControlKobo(tx: DbTransaction, key: string, kobo: number): Promise<void> {
  // The column is `updated_at`. A quoted `"updatedAt"` is case-sensitive and does not exist.
  await tx.execute(sql`
    UPDATE bank_controls SET value = ${fromKobo(kobo)}, updated_at = NOW() WHERE key = ${key}
  `);
}

/**
 * Check and process the referral milestone for a given referee. Idempotent, so it is safe to call
 * on every BVN verification and every wallet funding.
 *
 * On success the referral becomes `earned` and no money moves, unless `referral_auto_payout` is on,
 * in which case the payout is attempted afterwards.
 *
 * @param refereeId - the userId of the user who was referred
 */
export async function checkAndProcessMilestone(refereeId: string): Promise<void> {
  try {
    // Checked first so nothing accrues while the programme is off. The referral stays `pending`.
    if (!(await isReferralProgrammeEnabled())) return;

    const [referral] = await db
      .select()
      .from(referrals)
      .where(and(eq(referrals.refereeId, refereeId), eq(referrals.status, STATUS_PENDING)));

    if (!referral) return; // Not referred, or already earned/paid/rejected/settled

    /*
     * Condition 1: the referrer is BVN-verified and not suspended, since both sides are paid.
     * If the referrer verifies later, `recheckReferralsForReferrer` re-evaluates the referral,
     * because every other trigger fires on the referee's activity.
     */
    const [referrer] = await db
      .select({
        bvnVerified: users.bvnVerified,
        isSuspended: users.isSuspended,
      })
      .from(users)
      .where(eq(users.id, referral.referrerId));

    if (!referrer?.bvnVerified) return; // Referrer has not verified their own identity
    if (referrer.isSuspended) return; // Never pay into an account we have frozen

    // Condition 2: the referee's BVN is verified.
    const [referee] = await db
      .select({ bvnVerified: users.bvnVerified })
      .from(users)
      .where(eq(users.id, refereeId));

    if (!referee?.bvnVerified) return; // BVN not yet done

    // Condition 3: qualifying wallet funding exists. Raw SQL joins through wallets because
    // transactions has no userId column. The type filter excludes `referral_bonus` rows.
    const thresholdNgn = await getFundingThresholdNgn();
    const result = await db.execute(sql`
      SELECT COUNT(*) AS cnt
      FROM transactions t
      JOIN wallets w ON t.to_wallet_id = w.id
      WHERE w.user_id = ${refereeId}
        AND t.type IN ('funding', 'topup', 'credit')
        AND t.amount::numeric >= ${thresholdNgn}
        AND t.status = 'completed'
    `);
    const count = parseInt(String(rowsOf(result)[0]?.cnt ?? "0"), 10);

    if (count < 1) return; // No qualifying funding yet

    const rewardNgn = await getReferralRewardNgn();

    const earned = await db.transaction(async (tx) => {
      /*
       * Lock the referral row and confirm it is still pending, so a BVN verification and a
       * funding webhook landing together cannot both move it to earned. Raw SQL because Drizzle
       * has no exclusive row lock.
       */
      const [lockedReferral] = rowsOf(await tx.execute(sql`
        SELECT id, referrer_id, status FROM referrals
        WHERE id = ${referral.id} AND status = ${STATUS_PENDING}
        FOR UPDATE
      `));

      if (!lockedReferral) return false; // Another concurrent call already processed it

      /*
       * The budget cap is enforced in payReferral, when money moves, not here. Reserving budget at
       * earn time would let later-rejected referrals hold it. Do not add a budget counter update
       * here as well: it would double-count every referral against the cap. A duplicated budget
       * statement (a merge artefact) advances the counter twice per referral.
       */

      await tx.execute(sql`
        UPDATE referrals SET
          status = ${STATUS_EARNED},
          earned_at = NOW(),
          completed_at = NOW(),
          referrer_reward_ngn = ${rewardNgn.toFixed(2)},
          referee_reward_ngn = ${rewardNgn.toFixed(2)}
        WHERE id = ${referral.id}
      `);

      console.log(
        `[Referral] ✅ Milestone earned: referee=${refereeId} → referrer=${lockedReferral.referrer_id} ` +
        `₦${rewardNgn} each (awaiting payout)`,
      );
      return true;
    });

    if (!earned) return;

    /*
     * Runs after the earning transaction commits, so a payout failure (missing wallet, exhausted
     * budget) leaves the referral `earned` for an operator instead of rolling it back.
     */
    if (await isAutoPayoutEnabled()) {
      const result = await payReferral(referral.id, { approvedBy: "system:auto_payout" });
      if (!result.ok) {
        console.warn(`[Referral] Auto-payout for referral ${referral.id} did not pay: ${result.reason}`);
      }
    } else {
      console.log(`[Referral] Auto-payout disabled — referral ${referral.id} awaits operator approval`);
    }
  } catch (err: any) {
    // Non-fatal: a milestone failure must never break the primary flow.
    console.error("[Referral] Milestone check error:", err.message);
  }
}

/**
 * Re-evaluate the referrals where this user is the referrer.
 *
 * Other milestone triggers fire on the referee's activity, so a referral waiting only on the
 * referrer's BVN would otherwise stay `pending` forever. Bounded at 50 rows per call.
 */
export async function recheckReferralsForReferrer(referrerId: string): Promise<void> {
  try {
    if (!(await isReferralProgrammeEnabled())) return;

    const pending = await db
      .select({ refereeId: referrals.refereeId })
      .from(referrals)
      .where(and(eq(referrals.referrerId, referrerId), eq(referrals.status, STATUS_PENDING)))
      .limit(50);

    for (const row of pending) {
      // Reuses the whole gate so the two paths cannot disagree about what qualifies.
      await checkAndProcessMilestone(row.refereeId);
    }
  } catch (err: any) {
    console.error("[Referral] Referrer re-check error:", err.message);
  }
}

export type PayoutFailureReason =
  | "PROGRAMME_DISABLED"
  | "NOT_FOUND"
  | "ALREADY_PAID"
  | "REJECTED"
  | "LEGACY_SETTLED"
  | "NOT_EARNED"
  | "NO_AMOUNT"
  | "BUDGET_EXHAUSTED"
  | "WALLET_MISSING";

export type PayoutResult =
  | {
      ok: true;
      referralId: number;
      amountPerSideNgn: number;
      totalPaidNgn: number;
      referrerId: string;
      refereeId: string;
      referrerTransactionId: number;
      refereeTransactionId: number;
    }
  | { ok: false; reason: PayoutFailureReason; referralId: number; message: string };

const FAILURE_MESSAGES: Record<PayoutFailureReason, string> = {
  PROGRAMME_DISABLED:
    "The referral programme is switched off. Switch it back on to pay this reward.",
  NOT_FOUND: "Referral not found.",
  ALREADY_PAID: "This referral has already been paid. No money was moved.",
  REJECTED: "This referral was rejected. Nothing is owed.",
  LEGACY_SETTLED: "This referral was already settled under the previous free-transfer-token scheme.",
  NOT_EARNED: "This referral has not met the milestone yet, so there is nothing to pay.",
  NO_AMOUNT: "This referral has no reward amount recorded.",
  BUDGET_EXHAUSTED: "The referral promotion budget cap has been reached. Raise the cap to pay this reward.",
  WALLET_MISSING: "One of the two parties has no wallet, so the reward cannot be credited.",
};

function fail(referralId: number, reason: PayoutFailureReason): PayoutResult {
  return { ok: false, reason, referralId, message: FAILURE_MESSAGES[reason] };
}

/**
 * Pay a referral: credit ₦X to the referrer and ₦X to the referee.
 *
 * Both credits, both ledger rows, the budget counter and the status change happen in one
 * transaction. The row is locked with `SELECT ... FOR UPDATE` and only an `earned` row is paid, so
 * a repeated or concurrent approval returns ALREADY_PAID and moves nothing. The amount comes from
 * the row, never from the caller.
 *
 * @param referralId - the referral to pay
 * @param opts.approvedBy - admin user id, or "system:auto_payout"
 */
export async function payReferral(
  referralId: number,
  opts: { approvedBy: string },
): Promise<PayoutResult> {
  /*
   * The master switch. Every payout route comes through here. It is read outside the transaction
   * because reading a control off the pool inside one can exhaust it (see getControl's executor).
   */
  if (!(await isReferralProgrammeEnabled())) {
    return fail(referralId, "PROGRAMME_DISABLED");
  }

  return await db.transaction(async (tx) => {
    // Locking the referral row prevents double approval.
    const [locked] = rowsOf(await tx.execute(sql`
      SELECT id, referrer_id, referee_id, status,
             referrer_reward_ngn, referee_reward_ngn
      FROM referrals WHERE id = ${referralId}
      FOR UPDATE
    `));

    if (!locked) return fail(referralId, "NOT_FOUND");

    if (locked.status === STATUS_PAID) return fail(referralId, "ALREADY_PAID");
    if (locked.status === STATUS_REJECTED) return fail(referralId, "REJECTED");
    if (locked.status === STATUS_LEGACY_SETTLED) return fail(referralId, "LEGACY_SETTLED");
    if (locked.status !== STATUS_EARNED) return fail(referralId, "NOT_EARNED");

    const referrerKobo = toKobo(String(locked.referrer_reward_ngn ?? "0"));
    const refereeKobo = toKobo(String(locked.referee_reward_ngn ?? "0"));
    if (referrerKobo <= 0 || refereeKobo <= 0) return fail(referralId, "NO_AMOUNT");
    const totalKobo = addKobo(referrerKobo, refereeKobo);

    // Budget cap, in naira, under a row lock.
    const capKobo = await lockedControlKobo(
      tx, "referral_cash_budget_cap_ngn", REFERRAL_CASH_BUDGET_CAP_NGN_DEFAULT,
    );
    const paidKobo = await lockedControlKobo(tx, "referral_cash_paid_ngn", 0);
    // All-or-nothing: if the budget cannot cover both sides, leave the referral `earned`.
    if (subKobo(capKobo, paidKobo) < totalKobo) return fail(referralId, "BUDGET_EXHAUSTED");

    const [referrerWallet] = await tx
      .select({ id: wallets.id }).from(wallets).where(eq(wallets.userId, String(locked.referrer_id)));
    const [refereeWallet] = await tx
      .select({ id: wallets.id }).from(wallets).where(eq(wallets.userId, String(locked.referee_id)));
    if (!referrerWallet || !refereeWallet) return fail(referralId, "WALLET_MISSING");

    /*
     * Credit through storage.creditWallet with our transaction, so both credits and ledger rows
     * commit together with the helper's row lock and balance snapshot.
     *
     * Wallets are locked in ascending id order to avoid deadlock between payouts that share a party.
     * No `capLimit` is passed, so a promised reward is not stranded by the recipient's KYC ceiling
     * (bill refunds do the same).
     */
    const referrerAmount = koboToNumber(referrerKobo);
    const refereeAmount = koboToNumber(refereeKobo);
    const legs =
      referrerWallet.id <= refereeWallet.id
        ? [
            { walletId: referrerWallet.id, amount: referrerAmount, side: "referrer" as const },
            { walletId: refereeWallet.id, amount: refereeAmount, side: "referee" as const },
          ]
        : [
            { walletId: refereeWallet.id, amount: refereeAmount, side: "referee" as const },
            { walletId: referrerWallet.id, amount: referrerAmount, side: "referrer" as const },
          ];

    let referrerTransactionId = 0;
    let refereeTransactionId = 0;
    for (const leg of legs) {
      const note =
        leg.side === "referrer"
          ? "Referral reward — your invited friend qualified"
          : "Referral welcome reward — thanks for joining with a referral code";
      const { transaction } = await storage.creditWallet(
        leg.walletId, leg.amount, note, REFERRAL_LEDGER_TYPE,
        { gatewayReference: `REFERRAL-${referralId}-${leg.side.toUpperCase()}`, tx },
      );
      if (leg.side === "referrer") referrerTransactionId = transaction.id;
      else refereeTransactionId = transaction.id;
    }

    // Advance the naira spend counter exactly once.
    await setControlKobo(tx, "referral_cash_paid_ngn", addKobo(paidKobo, totalKobo));

    await tx.execute(sql`
      UPDATE referrals SET
        status = ${STATUS_PAID},
        approved_at = NOW(),
        approved_by = ${opts.approvedBy},
        paid_at = NOW(),
        referrer_transaction_id = ${referrerTransactionId},
        referee_transaction_id = ${refereeTransactionId}
      WHERE id = ${referralId}
    `);

    console.log(
      `[Referral] 💸 Paid referral ${referralId}: ₦${referrerAmount} to referrer, ` +
      `₦${refereeAmount} to referee (by ${opts.approvedBy})`,
    );

    return {
      ok: true as const,
      referralId,
      amountPerSideNgn: referrerAmount,
      totalPaidNgn: koboToNumber(totalKobo),
      referrerId: String(locked.referrer_id),
      refereeId: String(locked.referee_id),
      referrerTransactionId,
      refereeTransactionId,
    };
  });
}

export type RejectResult =
  | { ok: true; referralId: number }
  | { ok: false; reason: "NOT_FOUND" | "NOT_EARNED" | "ALREADY_PAID" | "ALREADY_REJECTED"; referralId: number; message: string };

/**
 * Decline a referral. Records who declined it and why, and pays nothing. Uses the same locked read
 * as the payout, so a reject cannot race an approve.
 */
export async function rejectReferral(
  referralId: number,
  opts: { rejectedBy: string; reason: string },
): Promise<RejectResult> {
  return await db.transaction(async (tx) => {
    const [locked] = rowsOf(await tx.execute(sql`
      SELECT id, status FROM referrals WHERE id = ${referralId} FOR UPDATE
    `));

    if (!locked) {
      return { ok: false as const, reason: "NOT_FOUND" as const, referralId, message: "Referral not found." };
    }
    if (locked.status === STATUS_PAID) {
      return {
        ok: false as const, reason: "ALREADY_PAID" as const, referralId,
        message: "This referral has already been paid and cannot be rejected.",
      };
    }
    if (locked.status === STATUS_REJECTED) {
      return {
        ok: false as const, reason: "ALREADY_REJECTED" as const, referralId,
        message: "This referral was already rejected.",
      };
    }
    // `pending` and `earned` may both be rejected, so fraud can be closed before the milestone.
    // Legacy `completed` rows are not reopened.
    if (locked.status !== STATUS_EARNED && locked.status !== STATUS_PENDING) {
      return {
        ok: false as const, reason: "NOT_EARNED" as const, referralId,
        message: "Only pending or earned referrals can be rejected.",
      };
    }

    await tx.execute(sql`
      UPDATE referrals SET
        status = ${STATUS_REJECTED},
        rejected_at = NOW(),
        rejected_by = ${opts.rejectedBy},
        rejection_reason = ${opts.reason}
      WHERE id = ${referralId}
    `);

    console.log(`[Referral] 🚫 Rejected referral ${referralId} by ${opts.rejectedBy}: ${opts.reason}`);
    return { ok: true as const, referralId };
  });
}

export interface ReferralSummary {
  /** Whether the promotion is running at all. */
  programmeEnabled: boolean;
  rewardPerSideNgn: number;
  fundingThresholdNgn: number;
  autoPayoutEnabled: boolean;
  budgetCapNgn: number;
  budgetSpentNgn: number;
  budgetRemainingNgn: number;
  counts: { pending: number; earned: number; paid: number; rejected: number; legacySettled: number; total: number };
  /** Naira credited to date (both sides), from the referral rows themselves. */
  totalPaidNgn: number;
  /** Naira owed on referrals sitting in `earned`. */
  outstandingNgn: number;
}

/** Totals for the admin dashboard: earned, paid, outstanding and remaining budget. */
export async function getReferralSummary(): Promise<ReferralSummary> {
  const [
    programmeEnabled,
    rewardPerSideNgn,
    fundingThresholdNgn,
    autoPayoutEnabled,
    budgetCapNgn,
    budgetSpentNgn,
  ] = await Promise.all([
    isReferralProgrammeEnabled(),
    getReferralRewardNgn(),
    getFundingThresholdNgn(),
    isAutoPayoutEnabled(),
    getControlNumber("referral_cash_budget_cap_ngn"),
    getControlNumber("referral_cash_paid_ngn"),
  ]);

  const rows = rowsOf(await db.execute(sql`
    SELECT
      status,
      COUNT(*) AS cnt,
      COALESCE(SUM(referrer_reward_ngn::numeric + referee_reward_ngn::numeric), 0) AS total_ngn
    FROM referrals
    GROUP BY status
  `));

  const counts = { pending: 0, earned: 0, paid: 0, rejected: 0, legacySettled: 0, total: 0 };
  let totalPaidKobo = 0;
  let outstandingKobo = 0;

  for (const row of rows) {
    const cnt = parseInt(String(row.cnt ?? "0"), 10) || 0;
    counts.total += cnt;
    switch (String(row.status)) {
      case STATUS_PENDING: counts.pending += cnt; break;
      case STATUS_EARNED:
        counts.earned += cnt;
        outstandingKobo = addKobo(outstandingKobo, toKobo(String(row.total_ngn ?? "0")));
        break;
      case STATUS_PAID:
        counts.paid += cnt;
        totalPaidKobo = addKobo(totalPaidKobo, toKobo(String(row.total_ngn ?? "0")));
        break;
      case STATUS_REJECTED: counts.rejected += cnt; break;
      case STATUS_LEGACY_SETTLED: counts.legacySettled += cnt; break;
    }
  }

  const capKobo = toKobo(budgetCapNgn);
  const spentKobo = toKobo(budgetSpentNgn);
  return {
    programmeEnabled,
    rewardPerSideNgn,
    fundingThresholdNgn,
    autoPayoutEnabled,
    budgetCapNgn,
    budgetSpentNgn,
    budgetRemainingNgn: koboToNumber(Math.max(0, subKobo(capKobo, spentKobo))),
    counts,
    totalPaidNgn: koboToNumber(totalPaidKobo),
    outstandingNgn: koboToNumber(outstandingKobo),
  };
}

/**
 * One customer's own referral figures, in naira. `earnedNgn` counts qualified rewards not yet
 * credited, so the screen can show "being reviewed".
 */
export async function getUserReferralStats(userId: string): Promise<{
  pending: number;
  earned: number;
  paid: number;
  rejected: number;
  legacySettled: number;
  earnedNgn: number;
  paidNgn: number;
}> {
  const rows = await db
    .select({
      status: referrals.status,
      rewardNgn: referrals.referrerRewardNgn,
    })
    .from(referrals)
    .where(eq(referrals.referrerId, userId));

  const stats = { pending: 0, earned: 0, paid: 0, rejected: 0, legacySettled: 0, earnedNgn: 0, paidNgn: 0 };
  let earnedKobo = 0;
  let paidKobo = 0;
  for (const row of rows) {
    switch (row.status) {
      case STATUS_PENDING: stats.pending++; break;
      case STATUS_EARNED:
        stats.earned++;
        earnedKobo = addKobo(earnedKobo, toKobo(String(row.rewardNgn ?? "0")));
        break;
      case STATUS_PAID:
        stats.paid++;
        paidKobo = addKobo(paidKobo, toKobo(String(row.rewardNgn ?? "0")));
        break;
      case STATUS_REJECTED: stats.rejected++; break;
      case STATUS_LEGACY_SETTLED: stats.legacySettled++; break;
    }
  }
  stats.earnedNgn = koboToNumber(earnedKobo);
  stats.paidNgn = koboToNumber(paidKobo);
  return stats;
}

/**
 * Resolve a referral code to its owner plus everyone who signed up with it. Case-insensitive and
 * trimmed, because codes get copied out of chat messages.
 */
export async function findReferralsByCode(code: string): Promise<{
  owner: {
    id: string; email: string | null; firstName: string | null; lastName: string | null;
    referralCode: string | null; createdAt: Date | null;
  } | null;
  referrals: any[];
}> {
  const normalised = code.trim().toUpperCase();
  if (!normalised) return { owner: null, referrals: [] };

  const [owner] = await db
    .select({
      id: users.id,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      referralCode: users.referralCode,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(sql`UPPER(${users.referralCode}) = ${normalised}`);

  if (!owner) return { owner: null, referrals: [] };

  const rows = rowsOf(await db.execute(sql`
    SELECT
      r.id, r.status, r.created_at, r.earned_at, r.completed_at, r.paid_at,
      r.approved_at, r.approved_by, r.rejected_at, r.rejection_reason,
      r.referrer_reward_ngn, r.referee_reward_ngn, r.tokens_awarded,
      re.id AS referee_id, re.email AS referee_email,
      re.first_name AS referee_first, re.last_name AS referee_last,
      re.bvn_verified AS referee_bvn_verified
    FROM referrals r
    JOIN users re ON r.referee_id = re.id
    WHERE r.referrer_id = ${owner.id}
    ORDER BY r.created_at DESC
    LIMIT 200
  `));

  return { owner, referrals: rows };
}

/** Admin list, optionally filtered to one status. */
export async function listReferrals(opts: { status?: string; limit?: number } = {}): Promise<any[]> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
  const statusFilter = opts.status && isReferralStatus(opts.status) ? opts.status : null;
  const rows = rowsOf(await db.execute(sql`
    SELECT
      r.id, r.status, r.created_at, r.earned_at, r.completed_at, r.paid_at,
      r.approved_at, r.approved_by, r.rejected_at, r.rejected_by, r.rejection_reason,
      r.referrer_reward_ngn, r.referee_reward_ngn, r.tokens_awarded,
      r.referrer_id, r.referee_id,
      ru.email AS referrer_email, ru.first_name AS referrer_first, ru.last_name AS referrer_last,
      ru.referral_code,
      re.email AS referee_email, re.first_name AS referee_first, re.last_name AS referee_last,
      re.bvn_verified AS referee_bvn_verified
    FROM referrals r
    JOIN users ru ON r.referrer_id = ru.id
    JOIN users re ON r.referee_id = re.id
    ${statusFilter ? sql`WHERE r.status = ${statusFilter}` : sql``}
    ORDER BY r.created_at DESC
    LIMIT ${limit}
  `));
  return rows;
}
