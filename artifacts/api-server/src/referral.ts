/**
 * server/referral.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Referral System — Code Generation, Milestone Verification, Cash Rewards
 *
 * ## What changed, and why it matters
 *
 * This used to award `TOKEN_REWARD = 3` free-transfer tokens to the REFERRER
 * only. It now pays ₦500 of real money to BOTH the referrer and the referee, and
 * because that is real money it is a TWO-STEP process: earning a reward and
 * being paid it are separate states, and an operator decides when (or whether)
 * the money moves.
 *
 * The free-transfer-token feature itself is untouched — `users.freeTransferTokens`
 * still exists, is still consumed by the pricing engine, and is still adjustable
 * by an admin. It is only this reward path that no longer mints tokens.
 *
 * ## Flow
 *
 *   1. On signup: generate a unique referral code for every new user. If the
 *      signup request included someone else's code, log the relationship in
 *      `referrals` with status="pending". An unknown code is ignored, never fatal.
 *
 *   2. Milestone trigger: call checkAndProcessMilestone(refereeId) whenever:
 *      a. A user completes BVN verification (kycTier → 1)
 *      b. A wallet funding completes
 *
 *   3. Milestone conditions (BOTH must be true simultaneously):
 *      - bvnVerified = true
 *      - At least one wallet credit ≥ `referral_funding_threshold_ngn` (default
 *        ₦1,000) with status="completed"
 *      Both conditions are deliberate anti-abuse: without the funding bar, a farm
 *      of unfunded accounts collects cash.
 *
 *   4. On milestone: the referral moves to `earned` and the amount owed to each
 *      side is FROZEN onto the row. NOTHING is credited.
 *
 *   5. Payout: either an operator approves it (POST /api/admin/referrals/:id/approve)
 *      or, if `referral_auto_payout` is true, it is paid immediately on earning.
 *      Payment credits both wallets in ONE transaction and writes one ledger row
 *      per side, so each customer sees it on their statement.
 *
 * ## Status lifecycle
 *
 *   pending ──(milestone met)──► earned ──(approved / auto)──► paid
 *                                  └──────(operator declines)──► rejected
 *
 *   `completed` is a LEGACY terminal status. See the note on STATUS_LEGACY_SETTLED.
 *
 * ## Security
 *   - Users cannot refer themselves (checked in registerReferral).
 *   - One referral per referee (UNIQUE index on referrals.referee_id).
 *   - The reward amount is read from bank_controls on the server and frozen onto
 *     the row; no client input reaches it.
 *   - Payout uses a locked read of the referral row, so approving twice — or
 *     concurrently — pays exactly once.
 *   - A naira budget cap bounds total promotional spend.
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
 * `execute` resolves to a DRIVER RESULT OBJECT, not an array, and the shape
 * differs between node-postgres (`{ rows: [...] }`) and PGlite — which is why
 * `adminFinance.ts` and `psb-bills.ts` both unwrap defensively and say so.
 *
 * The previous version of this file cast every raw result straight to `any[]`
 * and indexed it (`rows[0]?.cnt`, `const [lockedReferral] = ...`). Under
 * node-postgres that indexes a plain object, so it yielded `undefined` every
 * time: the qualifying-funding count read as 0 and the locked-referral read as
 * absent, both of which take an early `return`. Combined with the `"updatedAt"`
 * write that threw, the reward path could not complete at all.
 */
function rowsOf(result: unknown): any[] {
  if (Array.isArray(result)) return result;
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? rows : [];
}

// ─── Status lifecycle ─────────────────────────────────────────────────────────

export const STATUS_PENDING = "pending";
export const STATUS_EARNED = "earned";
export const STATUS_PAID = "paid";
export const STATUS_REJECTED = "rejected";

/**
 * The old terminal status, kept for rows written before cash rewards existed.
 *
 * Those referrals were settled by awarding free-transfer tokens to the referrer,
 * which is the reward that was advertised at the time. They are deliberately NOT
 * migrated into `earned`: doing so would retroactively owe every historical
 * referral ₦500 of real money that was never promised and never budgeted for.
 * The engine treats `completed` as settled-and-closed and never writes it again.
 */
export const STATUS_LEGACY_SETTLED = "completed";

/** Statuses that represent a finished referral — nothing further is owed. */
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
 * The ledger `type` for a referral payout.
 *
 * Deliberately NOT "credit"/"funding"/"topup": those are the types
 * checkAndProcessMilestone counts as qualifying funding, so reusing one would let
 * a referral bonus itself satisfy somebody else's funding requirement — free
 * money bootstrapping more free money.
 */
export const REFERRAL_LEDGER_TYPE = "referral_bonus";

// ─── Code Generation ──────────────────────────────────────────────────────────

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
  // Extremely unlikely — fallback with timestamp entropy
  return "PP" + Date.now().toString(36).toUpperCase().slice(-6);
}

/**
 * Return this user's referral code, minting one if the account does not have it.
 *
 * ## Why this exists
 *
 * A code was issued in exactly ONE place — the signup handler — so an account
 * that did not come through that specific path has `referral_code = NULL`
 * forever. That covers every user who registered before the referral feature
 * shipped, every account created by an admin or a seed script, and anyone who
 * arrived through the OIDC/social path. `GET /api/user/referral` then returned
 * `referralCode: null` truthfully, both apps rendered "No referral code found",
 * and the share link read `?ref=null`.
 *
 * The reported symptom was "referral code is not showing". The screen was fine;
 * there was genuinely no code to show. Issuing it lazily on first read fixes the
 * accounts that already exist AND any future path that forgets to mint one,
 * which a one-off backfill would not.
 *
 * ## Why the write is conditional
 *
 * The UPDATE carries `AND referral_code IS NULL`, so two concurrent requests for
 * the same user cannot overwrite each other — the loser's update matches zero
 * rows and it re-reads the winner's code instead of handing the customer a
 * second code for the same account. A code that changes between two screens
 * would look like a bug and, worse, would silently orphan any code already
 * shared with a friend.
 *
 * A collision against the unique index (another user taking the same code
 * between the availability check and the write) is retried rather than thrown:
 * the caller asked for a code, and a 1-in-a-billion race is not a reason to
 * fail a page load.
 */
export async function ensureReferralCode(userId: string): Promise<string | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [row] = await db
      .select({ referralCode: users.referralCode })
      .from(users)
      .where(eq(users.id, userId));

    // No such user — the caller decides what that means (the route 404s).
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
      /*
       * Unique-index collision on the code itself. Retry with fresh entropy.
       * Anything else is a real fault and must not be swallowed into a null,
       * which the UI would render as "no code" — the very bug being fixed.
       */
      const isUniqueViolation = err?.code === "23505";
      if (!isUniqueViolation) throw err;
    }
  }
  // Exhausted retries: report honestly rather than inventing a code that may
  // already belong to somebody else.
  console.error(`[Referral] Could not issue a referral code for ${userId} after 5 attempts`);
  return null;
}

// ─── Referral Registration ────────────────────────────────────────────────────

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

    // Find the referrer
    const [referrer] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.referralCode, code));

    if (!referrer) {
      console.log(`[Referral] Code "${code}" not found — ignoring`);
      return;
    }

    // Prevent self-referral
    if (referrer.id === refereeId) {
      console.log(`[Referral] Self-referral attempt by ${refereeId} — ignored`);
      return;
    }

    // Insert referral (UNIQUE constraint on referee_id prevents duplicates)
    await db.insert(referrals).values({
      referrerId: referrer.id,
      refereeId,
      status: STATUS_PENDING,
    }).onConflictDoNothing();

    console.log(`[Referral] Logged: referrer=${referrer.id} → referee=${refereeId}`);
  } catch (err: any) {
    // Non-fatal — referral logging failure should not block signup
    console.error("[Referral] registerReferral error:", err.message);
  }
}

// ─── Operator-configured amounts ──────────────────────────────────────────────

type Executor = Parameters<typeof getControlNumber>[1];

/** The cash reward per side, in naira. Server-side only — never from a request. */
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
 * Is the promotion running at all?
 *
 * Checked in two places, and both are deliberate:
 *
 *   - `checkAndProcessMilestone`, so nothing new accrues while the programme is off.
 *     A referral that would have qualified stays `pending`, and qualifies later if the
 *     programme is switched back on — no reward is silently forfeited, and none is
 *     silently promised either.
 *   - `payReferral`, which is the single place money moves. Guarding there catches all
 *     three ways a payout can be triggered — an operator approving one, the batch
 *     route, and auto-payout — instead of relying on each caller to remember.
 *
 * Defaults to ON when the control row is absent (see DEFAULTS in controls.ts), so a
 * database that predates the switch keeps behaving as it did.
 */
export async function isReferralProgrammeEnabled(exec?: Executor): Promise<boolean> {
  return await getControlBool("referral_enabled", exec);
}

/**
 * Ensure a bank_controls row exists, then read it back under a row lock.
 *
 * The lock is what makes the budget accounting safe: two concurrent payouts both
 * reading "₦900 spent of ₦1,000" would both decide there was room. The INSERT
 * first is needed because a `SELECT ... FOR UPDATE` on a missing row locks
 * nothing at all, which would silently drop the guarantee.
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
  /*
   * `updated_at`, not `"updatedAt"`.
   *
   * The previous version of this file wrote `"updatedAt" = NOW()` — a quoted
   * camelCase identifier. The physical column is `updated_at` (see
   * lib/db/src/schema/schema.ts: `updatedAt: timestamp("updated_at")`), so
   * Postgres raised `column "updatedAt" of relation "bank_controls" does not
   * exist` and the surrounding try/catch swallowed it. Quoted identifiers are
   * case-sensitive; unquoted ones are folded to lower case, which is why the rest
   * of the codebase gets away with not quoting.
   */
  await tx.execute(sql`
    UPDATE bank_controls SET value = ${fromKobo(kobo)}, updated_at = NOW() WHERE key = ${key}
  `);
}

// ─── Milestone Verification ───────────────────────────────────────────────────

/**
 * Check and process the referral milestone for a given referee.
 * Idempotent — safe to call on every BVN verify and every wallet funding.
 *
 * Milestone requirements (BOTH must be true):
 *   1. bvnVerified = true
 *   2. At least one wallet credit ≥ `referral_funding_threshold_ngn`, completed
 *
 * On success the referral becomes `earned` and NO money moves. Payment is a
 * separate, operator-controlled step — unless `referral_auto_payout` is on, in
 * which case the payout is attempted immediately afterwards.
 *
 * @param refereeId - the userId of the user who was referred
 */
export async function checkAndProcessMilestone(refereeId: string): Promise<void> {
  try {
    /*
     * Is there a promotion at all?
     *
     * Checked first so that nothing accrues while the programme is off. The referral
     * stays `pending` rather than being rejected, so switching the programme back on
     * lets it qualify normally — a pause forfeits nothing and promises nothing.
     */
    if (!(await isReferralProgrammeEnabled())) return;

    // Fast exit: find a pending referral
    const [referral] = await db
      .select()
      .from(referrals)
      .where(and(eq(referrals.refereeId, refereeId), eq(referrals.status, STATUS_PENDING)));

    if (!referral) return; // Not referred, or already earned/paid/rejected/settled

    /*
     * ── Condition 1: the REFERRER is a verified customer ──────────────────────
     *
     * Both sides are paid, so both sides have to qualify. Only the referee used to be
     * checked, which meant an unverified account could collect ₦500 for every friend
     * it recruited while never completing identity verification itself — the cheap half
     * of a referral farm, since the referrer side needs no funding at all.
     *
     * BVN, specifically, because it is the one check that ties an account to a real
     * person a bank can trace. A suspended or login-blocked referrer is also refused:
     * paying a reward into an account we have frozen is not something to do quietly.
     *
     * If the referrer is not verified YET the referral stays `pending`, and
     * `recheckReferralsForReferrer` re-evaluates it when they do verify — otherwise a
     * referral could sit unqualified forever, because every other trigger here fires on
     * the REFEREE's activity and would never run again.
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

    // Check condition 2: the referee's BVN is verified
    const [referee] = await db
      .select({ bvnVerified: users.bvnVerified })
      .from(users)
      .where(eq(users.id, refereeId));

    if (!referee?.bvnVerified) return; // BVN not yet done

    // Check condition 3: qualifying wallet funding exists.
    // Use raw SQL to join through wallets (transactions table has no userId column).
    // The threshold is operator-configurable; `referral_bonus` rows are excluded by
    // the type filter so a payout can never satisfy this bar for anyone.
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

    // The amount owed per side, read from the server-side control.
    const rewardNgn = await getReferralRewardNgn();

    const earned = await db.transaction(async (tx) => {
      /*
       * Lock the referral row (FOR UPDATE) and confirm it is still pending.
       *
       * Raw SQL because this is the only way to take an exclusive row lock in
       * Drizzle. It stops two concurrent milestone triggers (the BVN verify and
       * the funding webhook can land at the same instant) from both passing the
       * "still pending" check and both moving the row to earned.
       */
      const [lockedReferral] = rowsOf(await tx.execute(sql`
        SELECT id, referrer_id, status FROM referrals
        WHERE id = ${referral.id} AND status = ${STATUS_PENDING}
        FOR UPDATE
      `));

      if (!lockedReferral) return false; // Another concurrent call already processed it

      /*
       * ── The budget cap is NOT checked here, deliberately ──────────────────
       *
       * Earning is a bookkeeping event; paying is when naira leaves. Reserving
       * budget at earn time would let referrals that are later rejected hold
       * budget hostage, and would have to be released on rejection. The cap is
       * therefore enforced in payReferral, at the moment money actually moves.
       *
       * ── What used to be here, and why it was wrong ────────────────────────
       *
       * This block previously ran TWO different budget implementations back to
       * back. The first was an `UPDATE bank_controls ... RETURNING (LEAST(...))`
       * whose arithmetic nested the same subtraction three times and combined it
       * with a GREATEST that could not have been correct; its result was assigned
       * to `budgetResult` and then never read. The second — introduced by a
       * comment that literally said "the above SQL is overly complex, use a
       * cleaner two-step" — did a locked read, application-side maths, and its
       * own increment.
       *
       * Both executed. So a single referral advanced the global awarded counter
       * TWICE, burning through the promotional budget at double the real rate and
       * making the cap silently stop paying rewards at half the configured spend.
       * It reads exactly like a merge artefact where a rewrite was pasted above
       * the original instead of replacing it, which is why this note exists: the
       * fix is the DELETION of the first statement, and re-adding it would
       * reintroduce the double-count.
       *
       * (The first statement also wrote `"updatedAt"`, a column that does not
       * exist — see setControlKobo. Because it threw, the whole milestone
       * transaction rolled back inside the catch below, so in practice NO
       * referral was ever completing at all.)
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
     * Auto-payout, if the operator has opted in.
     *
     * Runs AFTER the earning transaction commits rather than inside it: a payout
     * failure (a missing wallet, an exhausted budget) must leave the referral
     * safely `earned` for an operator to deal with, not roll back the fact that
     * the milestone was met and force it to be re-detected.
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
    // Non-fatal — milestone failure must never break the primary flow
    console.error("[Referral] Milestone check error:", err.message);
  }
}

/**
 * Re-evaluate the referrals where this user is the REFERRER.
 *
 * ## Why this has to exist
 *
 * Both parties must qualify before either is credited, and the referrer's own BVN is
 * one of the conditions. But every other trigger for a milestone check fires on the
 * REFEREE's activity — their BVN verification, their first qualifying funding. So a
 * referral whose only missing condition is the referrer's verification would sit
 * `pending` forever: the referee has already done everything they can do, and nothing
 * would ever look at the row again.
 *
 * Called from the same place the referee-side check is called, so verifying identity
 * settles referrals in both directions.
 *
 * Bounded at 50 rows per call. A referrer with more pending referrals than that is
 * either a genuine top recruiter, in which case the rest resolve on their next
 * verification event or an operator's review, or a farm — and either way this is not
 * the place to iterate over an unbounded set inside a request.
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
      // Re-uses the whole gate rather than duplicating it, so the two paths cannot
      // disagree about what qualifies.
      await checkAndProcessMilestone(row.refereeId);
    }
  } catch (err: any) {
    console.error("[Referral] Referrer re-check error:", err.message);
  }
}

// ─── Payout ───────────────────────────────────────────────────────────────────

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
 * Pay a referral: credit ₦X to the referrer AND ₦X to the referee.
 *
 * Both credits, both ledger rows, the budget counter and the status change all
 * happen in ONE database transaction, so it is impossible to pay one side and
 * not the other.
 *
 * IDEMPOTENT. The referral row is taken with `SELECT ... FOR UPDATE` and the
 * transition is only performed when the status is still exactly `earned`. A
 * second approval — a double-clicked button, a retried request, two admins at
 * once — finds the row already `paid` and returns ALREADY_PAID having moved
 * nothing.
 *
 * The amount comes from the referral row (frozen at earn time from the operator
 * control), never from a caller, so no request can inflate a payout.
 *
 * @param referralId - the referral to pay
 * @param opts.approvedBy - admin user id, or "system:auto_payout"
 */
export async function payReferral(
  referralId: number,
  opts: { approvedBy: string },
): Promise<PayoutResult> {
  /*
   * The master switch, checked before the transaction opens.
   *
   * This is the ONE place naira leaves for a referral, so guarding here covers every
   * route into it — an operator approving a single referral, the batch route, and
   * auto-payout — rather than trusting three call sites to each remember.
   *
   * Outside the transaction on purpose: reading a control off the pool from inside a
   * transaction can exhaust it (see the note on getControl's executor parameter), and
   * there is nothing to gain from atomicity here. A switch flipped in the same
   * millisecond as an approval resolves one way or the other, and both are correct.
   */
  if (!(await isReferralProgrammeEnabled())) {
    return fail(referralId, "PROGRAMME_DISABLED");
  }

  return await db.transaction(async (tx) => {
    // ── Lock the referral row; this is what makes double-approval impossible ──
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

    // ── Budget cap, in NAIRA, under a row lock ─────────────────────────────
    const capKobo = await lockedControlKobo(
      tx, "referral_cash_budget_cap_ngn", REFERRAL_CASH_BUDGET_CAP_NGN_DEFAULT,
    );
    const paidKobo = await lockedControlKobo(tx, "referral_cash_paid_ngn", 0);
    /*
     * All-or-nothing against the cap.
     *
     * A partial payout would either short one party or pay one and not the other,
     * both of which are worse than telling the operator the budget is spent and
     * leaving the referral `earned` so it can be paid once the cap is raised.
     */
    if (subKobo(capKobo, paidKobo) < totalKobo) return fail(referralId, "BUDGET_EXHAUSTED");

    // ── Resolve both wallets ────────────────────────────────────────────────
    const [referrerWallet] = await tx
      .select({ id: wallets.id }).from(wallets).where(eq(wallets.userId, String(locked.referrer_id)));
    const [refereeWallet] = await tx
      .select({ id: wallets.id }).from(wallets).where(eq(wallets.userId, String(locked.referee_id)));
    if (!referrerWallet || !refereeWallet) return fail(referralId, "WALLET_MISSING");

    /*
     * Credit through storage.creditWallet — the one helper every money path in
     * this codebase uses — passing our transaction so both credits and both
     * ledger rows commit together. Hand-rolling the balance UPDATE here would
     * bypass the row lock, the running-balance snapshot and the ledger write that
     * helper guarantees.
     *
     * Locks are taken in ascending wallet id order. Two concurrent payouts that
     * happen to share a party (a referrer with two referees earning at once)
     * would otherwise be able to grab the same two rows in opposite orders and
     * deadlock.
     *
     * No `capLimit` is passed: the KYC balance ceiling is there to stop a customer
     * being funded beyond their tier, and refusing to pay an already-promised
     * promotional reward because the recipient is near their ceiling would strand
     * the reward. Bill refunds credit the same way for the same reason.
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

    // ── Advance the naira spend counter exactly once ────────────────────────
    await setControlKobo(tx, "referral_cash_paid_ngn", addKobo(paidKobo, totalKobo));

    // ── Settle the referral (row locked above) ──────────────────────────────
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
 * Decline a referral. Records who declined it and why, and pays nothing.
 *
 * Uses the same locked read as the payout so a reject cannot race an approve:
 * whichever transaction takes the row lock first wins, and the other sees the
 * status it left behind.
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
    /*
     * Both `pending` and `earned` may be rejected: an operator who spots a
     * fraudulent signup should be able to close it out before the milestone
     * lands, not only after. Legacy `completed` rows are closed and are not
     * reopened for rejection.
     */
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

// ─── Reporting ────────────────────────────────────────────────────────────────

export interface ReferralSummary {
  /** Whether the promotion is running at all. The master switch. */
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
  /** Naira owed on referrals sitting in `earned` — the operator's queue value. */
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
 * One customer's own referral figures, in naira.
 *
 * `earnedNgn` counts rewards that have qualified but not yet been credited, which
 * is what lets the customer-facing screen say "being reviewed" instead of leaving
 * someone whose reward is sitting in `earned` to conclude it failed.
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
 * Resolve a referral code to its OWNER plus everyone who signed up with it.
 *
 * This is the admin search the operator asked for: type a code, get the person's
 * name. Matching is case-insensitive and trimmed because codes get copied out of
 * chat messages with stray whitespace.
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
