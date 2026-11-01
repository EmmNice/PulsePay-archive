/**
 * Find and retire virtual cards that were never issued at the card partner.
 *
 * `MOCK-` ids were fabricated by the previous card adapter when issuance was not configured;
 * `PENDING-` ids are issuances that were never confirmed. Operations on them now fail with
 * `CARD_NOT_ISSUED`, so this terminates them through `cardLifecycle.transition` to keep the status
 * machine and audit row. No provider call is made.
 *
 * Dry run unless `--apply`. Only those two prefixes are touched, cards with a balance are reported
 * instead, and already-terminated cards are skipped, so re-running is safe.
 *
 *     pnpm --filter @workspace/api-server exec tsx scripts/retire-unissued-cards.ts
 *     pnpm --filter @workspace/api-server exec tsx scripts/retire-unissued-cards.ts --apply
 *     ... --apply --limit=50        # work through it in batches
 *     ... --user=<userId>           # one customer only
 */
import { and, eq, like, ne, or } from "drizzle-orm";
import { db } from "../src/db";
import { virtualCards } from "@workspace/db";
import * as cardLifecycle from "../src/cards/lifecycle";

interface Args {
  apply: boolean;
  limit: number | null;
  userId: string | null;
}

function parseArgs(argv: string[]): Args {
  const apply = argv.includes("--apply");
  const limitArg = argv.find((a) => a.startsWith("--limit="));
  const userArg = argv.find((a) => a.startsWith("--user="));
  return {
    apply,
    limit: limitArg ? Number(limitArg.split("=")[1]) : null,
    userId: userArg ? userArg.split("=")[1] : null,
  };
}

/** Money still on the card, as a number. Cards store this as a numeric/string. */
function balanceOf(card: { balance?: unknown }): number {
  const n = Number(card.balance ?? 0);
  return Number.isFinite(n) ? n : 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const conditions = [
    or(like(virtualCards.cardId, "MOCK-%"), like(virtualCards.cardId, "PENDING-%")),
    // Skipping terminated cards keeps the script re-runnable.
    ne(virtualCards.status, "terminated"),
  ];
  if (args.userId) conditions.push(eq(virtualCards.userId, args.userId));

  const rows = await db
    .select()
    .from(virtualCards)
    .where(and(...conditions));

  const candidates = args.limit ? rows.slice(0, args.limit) : rows;

  console.log(
    `[retire-unissued-cards] ${rows.length} un-issued card(s) found` +
    (args.limit ? `, processing ${candidates.length}` : "") +
    (args.apply ? " — APPLYING" : " — DRY RUN, nothing will change"),
  );

  if (candidates.length === 0) {
    console.log("[retire-unissued-cards] Nothing to do.");
    return;
  }

  const skippedWithBalance: string[] = [];
  const retired: string[] = [];
  const failed: { cardId: string; reason: string }[] = [];

  for (const card of candidates) {
    const balance = balanceOf(card);
    const label = `${card.cardId} (user ${card.userId}, ${card.currency ?? "?"}, status ${card.status})`;

    if (balance > 0) {
      /*
       * A balance on a fabricated card was never held at the issuer, but it usually means a real
       * wallet debit and a refund owed. Leave it for a human; terminating would lose the evidence.
       */
      skippedWithBalance.push(`${label} — balance ${balance}`);
      continue;
    }

    if (!args.apply) {
      console.log(`  would terminate  ${label}`);
      retired.push(card.cardId);
      continue;
    }

    try {
      await cardLifecycle.transition({
        cardId: card.cardId,
        action: "TERMINATE",
        actorType: "SYSTEM",
        actorId: "retire-unissued-cards",
        /*
         * `ISSUER` because the issuer has no record of the card. The enum has no closer member,
         * so `note` carries the specific reason.
         */
        reason: "ISSUER",
        note: "Never issued at the card partner (legacy MOCK-/PENDING- id). Retired by retire-unissued-cards.",
      });
      console.log(`  terminated       ${label}`);
      retired.push(card.cardId);
    } catch (err) {
      const reason = (err as Error).message;
      console.error(`  FAILED           ${label} — ${reason}`);
      failed.push({ cardId: card.cardId, reason });
    }
  }

  console.log("\n[retire-unissued-cards] Summary");
  console.log(`  ${args.apply ? "terminated" : "would terminate"}: ${retired.length}`);
  console.log(`  skipped (non-zero balance, needs a human): ${skippedWithBalance.length}`);
  for (const s of skippedWithBalance) console.log(`    ${s}`);
  if (failed.length) {
    console.log(`  failed: ${failed.length}`);
    for (const f of failed) console.log(`    ${f.cardId} — ${f.reason}`);
  }
  if (!args.apply) {
    console.log("\n  Dry run. Re-run with --apply to make these changes.");
  }
  if (skippedWithBalance.length) {
    console.log(
      "\n  The skipped cards report a balance. That figure was very likely fabricated by\n" +
      "  the old adapter, but the wallet debit behind it was real — treat each as a\n" +
      "  possible refund owed, not as money held at the card partner.",
    );
  }

  // Non-zero exit when something needs attention, so this is usable in a pipeline.
  if (failed.length) process.exitCode = 1;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((err) => {
    console.error("[retire-unissued-cards] Fatal:", err);
    process.exit(1);
  });
