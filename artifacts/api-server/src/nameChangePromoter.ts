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
