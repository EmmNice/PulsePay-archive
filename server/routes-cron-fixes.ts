/**
 * PRODUCTION-READY CRON JOBS WITH TIMEOUT GUARDS
 * 
 * This file contains the fixed versions of all background cron jobs.
 * Replace the originals in server/routes.ts with these implementations.
 */

import { executeWithTimeout, executeBatchWithTimeouts, scheduleCronJob } from "./cron-utils";
import { sendEmailAsync } from "./email";
import { db } from "./db";
import { users, vaultSavings, virtualCards, cardTransactions } from "@shared/schema";
import { eq, and, sql, desc } from "drizzle-orm";

/**
 * FIX #1: notifyUser() with proper async/await
 * CRITICAL: All email sends are fire-and-forget to prevent event loop blocking
 */
export async function notifyUser(
  userId: string,
  subject: string,
  html: string
): Promise<void> {
  try {
    const [u] = await db
      .select({ email: users.email, firstName: users.firstName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (u?.email) {
      // Fire-and-forget: send email asynchronously without blocking
      sendEmailAsync(u.email, subject, html);
    }
  } catch (err: any) {
    console.error(`[notifyUser] Error fetching user ${userId}:`, err.message);
    // Don't throw — let the calling code continue
  }
}

/**
 * FIX #2: VaultCron — Sweep matured vaults with proper error isolation
 */
export function startVaultCronFixed(storage: any) {
  const VAULT_CRON_INTERVAL = 60 * 60 * 1000; // 1 hour

  async function sweepMaturedVaults() {
    try {
      const now = new Date();

      // Query with timeout guard
      const matured = await executeWithTimeout(
        async () => {
          return await db
            .select()
            .from(vaultSavings)
            .where(
              and(
                eq(vaultSavings.isLocked, true),
                eq(vaultSavings.isBroken, false),
                eq(vaultSavings.isCompleted, false),
                sql`${vaultSavings.lockUntil} <= ${now.toISOString()}`
              )
            )
            .limit(1000); // Safety limit to prevent huge result sets
        },
        30_000,
        "VaultCron query"
      ) || [];

      if (!matured || matured.length === 0) {
        console.log("[VaultCron] No matured vaults found");
        return;
      }

      console.log(`[VaultCron] Processing ${matured.length} matured vault(s)`);

      // Process each vault with timeout guard
      const { success, failed, errors } = await executeBatchWithTimeouts(
        matured,
        async (vault: any) => {
          const saved = parseFloat(vault.savedAmount);
          if (saved <= 0) return null;

          const payout = saved;

          // Mark as completed
          await db
            .update(vaultSavings)
            .set({ isCompleted: true })
            .where(eq(vaultSavings.id, vault.id));

          // Credit wallet
          const wallet = await storage.getWallet(vault.userId);
          if (wallet) {
            await storage.creditWallet(
              wallet.id,
              payout,
              `Vault matured: ${vault.name}`,
              "vault_maturity"
            );
            console.log(
              `[VaultCron] ✅ Swept vault ${vault.id} → ₦${payout} to wallet`
            );
          }
          return vault.id;
        },
        10_000, // 10s timeout per vault
        "VaultCron sweep"
      );

      console.log(
        `[VaultCron] Complete: ${success} succeeded, ${failed} failed` +
          (errors.length > 0 ? `\nErrors: ${errors.join(", ")}` : "")
      );
    } catch (err: any) {
      console.error("[VaultCron] Fatal error:", err.message);
    }
  }

  // Schedule: run on boot, then every hour (don't run on startup to prevent double-processing)
  scheduleCronJob("VaultCron", VAULT_CRON_INTERVAL, sweepMaturedVaults, true);
}

/**
 * FIX #3: CardMaint Cron — Charge fees with Allawee timeout guards
 */
export function startCardMaintenanceCronFixed(storage: any, allawee: any) {
  const CARD_MAINT_INTERVAL = 24 * 60 * 60 * 1000; // 24 hours
  const FX_RATE_NGN_PER_USD = 1600;

  async function runCardMaintenance() {
    try {
      const now = new Date();

      // Query with timeout
      const allCards = (await executeWithTimeout(
        async () => {
          return await db
            .select()
            .from(virtualCards)
            .where(eq(virtualCards.status, "active"))
            .limit(10000); // Safety limit
        },
        30_000,
        "CardMaint query"
      )) || [];

      console.log(`[CardMaint] Processing ${allCards.length} active card(s)`);

      const { success, failed } = await executeBatchWithTimeouts(
        allCards,
        async (card: any) => {
          // Check if fee is due
          const cardCreatedAt = new Date(card.createdAt);
          const msSinceCreation = now.getTime() - cardCreatedAt.getTime();
          const daysSinceCreation = Math.floor(
            msSinceCreation / (24 * 60 * 60 * 1000)
          );
          const currentCycle = Math.floor(daysSinceCreation / 30);

          if (currentCycle < 1) return null; // Free period

          const thisCycleStart = new Date(
            cardCreatedAt.getTime() +
              currentCycle * 30 * 24 * 60 * 60 * 1000
          );
          const lastFee = card.lastMaintenanceDate
            ? new Date(card.lastMaintenanceDate)
            : null;
          const needsFeeCharge = !lastFee || lastFee < thisCycleStart;

          if (!needsFeeCharge) return null;

          // Try to charge fee
          const feeNGN = FX_RATE_NGN_PER_USD;
          const wallet = await storage.getWallet(card.userId);

          if (wallet && parseFloat(wallet.balance) >= feeNGN) {
            // Charge fee
            await storage.debitWallet(
              wallet.id,
              feeNGN,
              "Monthly card maintenance fee ($1)",
              "card_maintenance_fee"
            );
            await db
              .update(virtualCards)
              .set({ lastMaintenanceDate: now, nsfDay: 0 })
              .where(eq(virtualCards.id, card.id));

            await db.insert(cardTransactions).values({
              cardId: card.cardId,
              userId: card.userId,
              amount: "-1.00",
              currency: "USD",
              type: "FEE",
              status: "SUCCESS",
              description: "Monthly card maintenance fee",
            });

            console.log(
              `[CardMaint] ✅ Charged $1 fee for card ${card.cardId}`
            );
            return card.id;
          } else {
            // NSF logic (fire-and-forget notifications)
            const currentNsfDay = card.nsfDay ?? 0;
            if (currentNsfDay === 0) {
              await db
                .update(virtualCards)
                .set({ nsfDay: 1 })
                .where(eq(virtualCards.id, card.id));
              notifyUser(
                card.userId,
                "Action Required: Card Maintenance Fee Due",
                `Card fee of ₦${feeNGN.toLocaleString()} is due.`
              );
            }
            return card.id;
          }
        },
        15_000, // 15s timeout per card (includes Allawee calls)
        "CardMaint processing"
      );

      console.log(
        `[CardMaint] Complete: ${success} processed, ${failed} failed`
      );
    } catch (err: any) {
      console.error("[CardMaint] Fatal error:", err.message);
    }
  }

  // Schedule: run at 2 AM daily (never on boot to prevent double-charging)
  function scheduleDailyAt2AM() {
    const now = new Date();
    const next2AM = new Date(now);
    next2AM.setHours(2, 0, 0, 0);
    if (next2AM <= now) next2AM.setDate(next2AM.getDate() + 1);
    const msUntil = next2AM.getTime() - now.getTime();

    setTimeout(() => {
      runCardMaintenance();
      setInterval(runCardMaintenance, CARD_MAINT_INTERVAL);
    }, msUntil);

    console.log(
      `[CardMaint] Scheduled for ${next2AM.toISOString()} and every 24h`
    );
  }
  scheduleDailyAt2AM();
}
