/**
 * Find and retire virtual cards that were never issued at the card partner.
 *
 * ## Why these exist
 *
 * The previous card adapter used to fabricate a card whenever issuance was not configured,
 * persisting it with an id prefixed `MOCK-`. `PENDING-` ids come from an issuance
 * that was started and never confirmed. The comments in `PaymentConfig.ts` and
 * `MockFacialProvider.ts` record that for a long stretch *every* row in
 * `virtual_cards` was a `MOCK-` card while customers were shown a PAN and a CVV.
 *
 * Until recently the adapter also answered every operation on such a card with
 * fabricated data — including funding confirmations for money that had genuinely
 * left the customer's wallet. That is fixed: those operations now refuse with
 * `CARD_NOT_ISSUED`. But refusing honestly is not the same as cleaning up. A
 * customer holding one of these still has a card in their list that looks real,
 * shows a masked number, and fails at everything except deletion.
 *
 * This script finds them and terminates them through the real lifecycle, so the
 * cards leave the customer's list with an audited reason instead of sitting there
 * failing.
 *
 * ## Safety
 *
 *   - **Dry run by default.** It prints what it would do and changes nothing unless
 *     `--apply` is passed. There is no combination of flags that terminates a card
 *     whose id does not carry one of the two prefixes.
 *   - Termination goes through `cardLifecycle.transition`, not a raw UPDATE, so the
 *     status machine, the audit row and the sync bookkeeping all happen exactly as
 *     they would for a customer-initiated termination. the previous card adapter deliberately
 *     allows termination for un-issued ids (nothing to send upstream), so no
 *     provider call is attempted.
 *   - It refuses to touch a card that holds a balance, and reports it instead.
 *     Retiring a card with money on it is a support conversation, not a script.
 *   - Already-terminated cards are skipped, so re-running is safe.
 *
 * ## Usage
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
    // Already gone. Skipping keeps the script re-runnable and the output honest.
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
       * Do not retire a card that reports a balance.
       *
       * On a fabricated card that figure is itself fabricated — `fundVirtualCard`
       * used to return the funded amount without contacting the issuer — so it does
       * NOT mean money is sitting at a card partner. What it does mean is that a
       * real wallet debit probably happened and was never delivered anywhere, which
       * is a refund owed to a customer. That needs a human, and terminating the row
       * would destroy the evidence of it.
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
         * `ISSUER` is the honest value from the existing enum: the issuer has no
         * record of this card, so the state we are following is theirs. The `note`
         * carries the specific reason, because the enum has no member for "we
         * fabricated this card and are now cleaning it up" and inventing one would
         * mean touching the status machine's types for a one-off migration.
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
