import { notifyUser } from "../notifications/notifyUser.js";
import { formatKobo } from "../money.js";
import { autoFundDedupeKey } from "./autoFundPolicy.js";
import type { AutoFundOutcome } from "./autoFund.js";

export async function notifyAutoFundOutcome(outcome: AutoFundOutcome): Promise<void> {
  try {
    const amount = formatKobo(outcome.amountKobo);
    const vaultLabel = outcome.vaultName ? `your ${outcome.vaultName} vault` : "your vault";

    if (outcome.status === "funded") {
      await notifyUser({
        userId: outcome.userId,
        title: "Vault deposit successful",
        body: `${amount} has been transferred from your wallet to ${vaultLabel}.`,
        type: "success",
        category: "MONEY",
        iconType: "trending-up",
        channelId: "transactions",
        data: { url: "/vault" },
        dedupeKey: autoFundDedupeKey(outcome.scheduleId, outcome.occurrenceKey, "funded"),
      });
      return;
    }

    if (outcome.status === "insufficient_funds") {
      const available = formatKobo(outcome.walletBalanceKobo ?? 0);
      await notifyUser({
        userId: outcome.userId,
        title: "Vault deposit not completed",
        body:
          `${amount} could not be transferred to ${vaultLabel} because your wallet balance was ${available}. ` +
          "No funds were debited. Your schedule remains active and will attempt the next transfer as usual.",
        type: "warning",
        category: "MONEY",
        iconType: "wallet",
        channelId: "transactions",
        data: { url: "/vault" },
        dedupeKey: autoFundDedupeKey(
          outcome.scheduleId,
          outcome.occurrenceKey,
          "insufficient",
        ),
      });
      return;
    }

    if (outcome.skipReason === "vault_completed") {
      await notifyUser({
        userId: outcome.userId,
        title: "Vault target reached",
        body:
          `Scheduled transfers to ${vaultLabel} have stopped because it has reached its target. ` +
          "Increase the target to resume them.",
        type: "success",
        category: "MONEY",
        iconType: "trending-up",
        channelId: "transactions",
        data: { url: "/vault" },
        dedupeKey: autoFundDedupeKey(outcome.scheduleId, outcome.occurrenceKey, "completed"),
      });
      return;
    }

    if (outcome.skipReason === "past_end_date") {
      await notifyUser({
        userId: outcome.userId,
        title: "Scheduled vault transfers ended",
        body: `Scheduled transfers to ${vaultLabel} have reached their end date and have stopped.`,
        type: "info",
        category: "MONEY",
        iconType: "info",
        channelId: "transactions",
        data: { url: "/vault" },
        dedupeKey: autoFundDedupeKey(outcome.scheduleId, outcome.occurrenceKey, "ended"),
      });
      return;
    }

  } catch (err) {
    console.error(
      `[VaultAutoFund] notify failed for schedule ${outcome.scheduleId} ` +
        `occurrence ${outcome.occurrenceKey}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

export async function notifyAutoFundOutcomes(outcomes: AutoFundOutcome[]): Promise<void> {
  for (const outcome of outcomes) {
    await notifyAutoFundOutcome(outcome);
  }
}

export async function notifySchedulesStopped(args: {
  userId: string;
  vaultId: number;
  vaultName: string;
  stopped: number;
}): Promise<void> {
  if (args.stopped <= 0) return;
  try {
    await notifyUser({
      userId: args.userId,
      title: "Scheduled vault transfers stopped",
      body:
        `Scheduled transfers to your ${args.vaultName} vault have been stopped because the vault was closed. ` +
        `Funds already deposited are not affected.`,
      type: "warning",
      category: "MONEY",
      iconType: "wallet",
      channelId: "transactions",
      data: { url: "/vault" },
      dedupeKey: `vault-autofund-stopped:${args.vaultId}`,
    });
  } catch (err) {
    console.error(
      `[VaultAutoFund] could not tell user ${args.userId} that vault ${args.vaultId} funding stopped: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
