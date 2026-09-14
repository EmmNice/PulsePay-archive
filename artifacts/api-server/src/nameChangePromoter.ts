/**
 * Applies name changes whose hour has elapsed.
 *
 * Split from nameChangeSchedule.ts for the same reason adminApprovers.ts is split from
 * fourEyes.ts: the decision logic there is pure and tested without a database, so the
 * one query it needs lives here instead of dragging `db` into it.
 *
 * ## Why a sweep rather than a timer
 *
 * A `setTimeout` an hour long does not survive a deploy, and this process is redeployed
 * far more often than once an hour. A name change armed at 14:00 and deployed over at
 * 14:05 would simply never land, and nothing would report it — the customer would just
 * find their old name still there the next day. A periodic pass over rows whose
 * effective time has passed is restart-proof by construction, which is the only property
 * that matters for something an hour out.
 *
 * ## Ordering that is load-bearing
 *
 * The card issuer re-sync reads the `users` row in a worker, later. It must therefore be
 * enqueued AFTER the name is written, not when the change was approved — enqueueing at
 * approval time pushes the OLD name to the issuer and then considers itself done, with
 * nothing to correct it afterwards. That was the trap in the original approval handler
 * and it is why `enqueueCardKycSync` moved here.
 */

import { and, eq, isNotNull, lte } from "drizzle-orm";
import { users } from "@workspace/db";
import { db as defaultDb } from "./db";
import { promoteNamePatch, cancelNamePatch, scheduledNameOf } from "./nameChangeSchedule";

type Database = typeof defaultDb;

export interface PromoteDeps {
  db?: Database;
  now?: Date;
  /** Told after the name is live, so the copy can be past tense truthfully. */
  notify?(input: { userId: string; firstName: string; lastName: string }): Promise<void> | void;
  /** Enqueued only after the write, so the worker reads the new name. */
  resync?(input: { userId: string; tier: number }): Promise<void> | void;
  /**
   * Told which surfaces still hold the old name after the promotion, so an operator can act.
   *
   * The card face is the one PulsePay cannot fix by writing a column — the name is embossed into the
   * issuer's record at creation and only a reissue changes it.
   */
  onStaleSurface?(input: { userId: string; surface: string }): void;
  onCorrupt?(input: { userId: string }): void;
}

export interface PromoteResult {
  promoted: number;
  cleared: number;
}

/**
 * One pass. Returns counts so the caller can log something meaningful rather than
 * "job ran".
 *
 * Each row is handled in its own try/catch: one customer whose card re-sync throws must
 * not prevent the other customers' names from being applied. A name that is due and not
 * applied is the failure this whole mechanism exists to avoid.
 */
export async function promoteDueNameChanges(deps: PromoteDeps = {}): Promise<PromoteResult> {
  const db = deps.db ?? defaultDb;
  const now = deps.now ?? new Date();
  let promoted = 0;
  let cleared = 0;

  const due = await db
    .select({
      id: users.id,
      kycTier: users.kycTier,
      pendingFirstName: users.pendingFirstName,
      pendingMiddleName: users.pendingMiddleName,
      pendingLastName: users.pendingLastName,
      pendingNameEffectiveAt: users.pendingNameEffectiveAt,
    })
    .from(users)
    .where(
      and(
        isNotNull(users.pendingNameEffectiveAt),
        lte(users.pendingNameEffectiveAt, now),
      ),
    )
    .limit(500);

  for (const row of due) {
    try {
      const patch = promoteNamePatch(row);

      if (!patch) {
        /*
         * Effective time set but the name itself is missing or unparseable. Applying it
         * would write an empty name onto a live account, so the schedule is cleared
         * instead and the row is reported. Leaving it would make this pass pick the same
         * broken row up every two minutes for ever.
         */
        await db.update(users).set(cancelNamePatch()).where(eq(users.id, row.id));
        deps.onCorrupt?.({ userId: row.id });
        cleared += 1;
        continue;
      }

      const scheduled = scheduledNameOf(row)!;

      /*
       * Guarded on the effective time still being the one we read. If the customer armed
       * a NEW change between the select and this update, that change has a later
       * effective time and must not be overwritten by this older one.
       */
      const applied = await db
        .update(users)
        .set(patch)
        .where(
          and(
            eq(users.id, row.id),
            eq(users.pendingNameEffectiveAt, scheduled.effectiveAt),
          ),
        )
        .returning({ id: users.id });

      if (applied.length === 0) continue;
      promoted += 1;

      /*
       * ── Why the wallet name is NOT written here ───────────────────────────────
       *
       * This sweep used to compose `First Last` and write it into
       * `virtual_accounts.account_name`. The intent was right — that column is the answer to an
       * ACCOUNT NAME ENQUIRY, what anybody about to pay this customer sees before they send
       * money — but the implementation could only ever make it wrong.
       *
       * The enquiry is answered by 9PSB, not by us. They compose the name themselves at
       * `open_wallet` and freeze it, and their WaaS surface has no rename call. So the value in
       * that column is meaningful only as a MIRROR of what they hold, which is precisely what
       * psb-account-name-source.test.ts documents: composing our own version produces a string
       * that disagrees with the bank in wording and in word order, and the Add money screen then
       * shows the customer a name that payers will not see.
       *
       * This is the self-serve `allowNameEdit` path. Nobody has emailed 9PSB an ID and an
       * authorisation letter, so 9PSB still hold the old name — and that IS the truth about what
       * a payer will be shown. Leaving the column alone is therefore the correct behaviour, and
       * the surface is reported so the mismatch is visible rather than assumed away.
       *
       * The reviewed path is different and lives elsewhere: an approval there happens only after
       * 9PSB confirm the amendment, and it mirrors their exact string — see
       * nameChangeApply.ts and THE PROVIDER GATE in the review route.
       */
      deps.onStaleSurface?.({ userId: row.id, surface: "virtual_accounts.account_name" });

      /*
       * The card face is NOT updated, and that is a provider limit rather than an omission.
       * `virtual_cards.name_on_card` is a snapshot of what was embossed at the issuer when the card
       * was created; there is no rename API for a card, and the only way to change it is to
       * terminate and reissue. Reported so it is visible rather than quietly wrong — see the
       * go-live checklist.
       */
      deps.onStaleSurface?.({ userId: row.id, surface: "virtual_cards.name_on_card" });

      // Only now that the row holds the new name.
      await deps.notify?.({
        userId: row.id,
        firstName: scheduled.name.firstName,
        lastName: scheduled.name.lastName,
      });
      await deps.resync?.({ userId: row.id, tier: row.kycTier ?? 0 });
    } catch {
      // Next pass will retry this row; the effective time is still in the past.
    }
  }

  return { promoted, cleared };
}
