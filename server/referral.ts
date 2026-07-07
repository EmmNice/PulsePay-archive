/**
 * server/referral.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Referral System — Code Generation, Milestone Verification, Token Rewards
 *
 * Flow:
 *   1. On signup: generate a unique referral code for every new user.
 *      If the signup request includes a referral code, log the relationship
 *      in the `referrals` table with status="pending".
 *
 *   2. Milestone trigger: call checkAndProcessMilestone(refereeId) whenever:
 *      a. A user completes BVN verification (kycTier → 1)
 *      b. A wallet funding of ≥ ₦1,000 completes
 *
 *   3. Milestone conditions (BOTH must be true simultaneously):
 *      - bvnVerified = true
 *      - At least one wallet credit of ≥ ₦1,000 with status="completed"
 *
 *   4. On milestone: award TOKEN_REWARD tokens to the REFERRER (not referee).
 *      Subject to a global budget cap in bank_controls.
 *
 * Security:
 *   - Users cannot refer themselves (checked at signup).
 *   - One referral per referee (UNIQUE constraint on referrals.referee_id).
 *   - Token award uses db.transaction() with re-check to prevent double-award.
 *   - Budget cap prevents runaway promotional spend.
 */

import { db } from "./db";
import { referrals, wallets, transactions, bankControls } from "@shared/schema";
import { users } from "@shared/models/auth";
import { eq, and, sql } from "drizzle-orm";

const TOKEN_REWARD = 3;         // tokens awarded per completed referral
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/1/I/O (ambiguous)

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
      status: "pending",
    }).onConflictDoNothing();

    console.log(`[Referral] Logged: referrer=${referrer.id} → referee=${refereeId}`);
  } catch (err: any) {
    // Non-fatal — referral logging failure should not block signup
    console.error("[Referral] registerReferral error:", err.message);
  }
}

// ─── Milestone Verification ───────────────────────────────────────────────────

/**
 * Check and process the referral milestone for a given referee.
 * Idempotent — safe to call on every BVN verify and every wallet funding.
 *
 * Milestone requirements (BOTH must be true):
 *   1. bvnVerified = true
 *   2. At least one wallet credit of ≥ ₦1,000 with status = "completed"
 *
 * @param refereeId - the userId of the user who was referred
 */
export async function checkAndProcessMilestone(refereeId: string): Promise<void> {
  try {
    // Fast exit: find a pending referral
    const [referral] = await db
      .select()
      .from(referrals)
      .where(and(eq(referrals.refereeId, refereeId), eq(referrals.status, "pending")));

    if (!referral) return; // Not referred, or already completed

    // Check condition 1: BVN verified
    const [referee] = await db
      .select({ bvnVerified: users.bvnVerified })
      .from(users)
      .where(eq(users.id, refereeId));

    if (!referee?.bvnVerified) return; // BVN not yet done

    // Check condition 2: qualifying wallet funding exists
    // Use raw SQL to join through wallets (transactions table has no userId column)
    const result = await db.execute(sql`
      SELECT COUNT(*) AS cnt
      FROM transactions t
      JOIN wallets w ON t.to_wallet_id = w.id
      WHERE w.user_id = ${refereeId}
        AND t.type IN ('funding', 'topup', 'credit')
        AND t.amount::numeric >= 1000
        AND t.status = 'completed'
    `);
    const rows = result as unknown as any[];
    const count = parseInt(String(rows[0]?.cnt ?? "0"), 10);

    if (count < 1) return; // No qualifying funding yet

    // Both conditions met — process the reward in a fully locked transaction
    await db.transaction(async (tx) => {
      // ── Step 1: Lock the referral row (FOR UPDATE) and confirm it's still pending ──
      // Using raw SQL SELECT FOR UPDATE is the only way to get an exclusive row lock
      // in Drizzle. This prevents two concurrent milestone triggers (BVN + funding)
      // from both passing the "still pending" check simultaneously.
      const [lockedReferral] = await tx.execute(sql`
        SELECT id, referrer_id, status FROM referrals
        WHERE id = ${referral.id} AND status = 'pending'
        FOR UPDATE
      `) as unknown as any[];

      if (!lockedReferral) return; // Another concurrent call already processed it

      // ── Step 2: Lock and atomically decrement the budget cap ──────────────
      // We use a single conditional UPDATE that reads and writes in one statement
      // to prevent any possibility of two transactions both deciding budget is available.
      // Returns the tokens actually awarded (0 if cap exhausted or row doesn't exist).
      const [budgetResult] = await tx.execute(sql`
        UPDATE bank_controls
        SET value = GREATEST(
          value::int,
          (
            SELECT LEAST(
              ${TOKEN_REWARD},
              COALESCE((SELECT value::int FROM bank_controls WHERE key = 'referral_reward_budget_cap'), 999999)
              - value::int
            )
          ) + value::int
        )::text,
        "updatedAt" = NOW()
        WHERE key = 'referral_tokens_awarded'
          AND value::int < COALESCE(
            (SELECT value::int FROM bank_controls WHERE key = 'referral_reward_budget_cap'),
            999999
          )
        RETURNING
          (LEAST(
            ${TOKEN_REWARD},
            COALESCE((SELECT value::int FROM bank_controls WHERE key = 'referral_reward_budget_cap'), 999999)
            - (value::int - LEAST(
                ${TOKEN_REWARD},
                COALESCE((SELECT value::int FROM bank_controls WHERE key = 'referral_reward_budget_cap'), 999999)
                - (value::int - ${TOKEN_REWARD})
              ))
          )) AS tokens_awarded
      `) as unknown as any[];

      // Simpler, more readable equivalent: do the math in application code after a locked read
      // The above SQL is overly complex. Use a cleaner two-step within the same tx with the row locked:
      const [capRow] = await tx.execute(sql`
        SELECT value FROM bank_controls WHERE key = 'referral_reward_budget_cap' FOR UPDATE
      `) as unknown as any[];
      const [awardedRow] = await tx.execute(sql`
        SELECT value FROM bank_controls WHERE key = 'referral_tokens_awarded' FOR UPDATE
      `) as unknown as any[];

      const cap = parseInt(String(capRow?.value ?? "999999"), 10);
      const alreadyAwarded = parseInt(String(awardedRow?.value ?? "0"), 10);
      const canAward = Math.max(0, cap - alreadyAwarded);
      const toAward = Math.min(TOKEN_REWARD, canAward);

      if (toAward > 0) {
        // ── Award tokens to the referrer ──────────────────────────────────
        await tx
          .update(users)
          .set({ freeTransferTokens: sql`${users.freeTransferTokens} + ${toAward}` })
          .where(eq(users.id, lockedReferral.referrer_id));

        // ── Increment global awarded counter (already locked above) ───────
        await tx.execute(sql`
          UPDATE bank_controls SET value = (value::int + ${toAward})::text, "updatedAt" = NOW()
          WHERE key = 'referral_tokens_awarded'
        `);

        console.log(`[Referral] ✅ Milestone: referee=${refereeId} → referrer=${lockedReferral.referrer_id} +${toAward} tokens`);
      } else {
        console.log(`[Referral] Budget cap hit (${alreadyAwarded}/${cap}) — no tokens for referral ${referral.id}`);
      }

      // ── Mark referral complete (row was locked above, safe to update) ──
      await tx.execute(sql`
        UPDATE referrals SET status = 'completed', completed_at = NOW(), tokens_awarded = ${toAward}
        WHERE id = ${referral.id}
      `);
    });
  } catch (err: any) {
    // Non-fatal — milestone failure must never break the primary flow
    console.error("[Referral] Milestone check error:", err.message);
  }
}
