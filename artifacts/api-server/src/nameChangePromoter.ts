import { and, eq, isNotNull, lte } from "drizzle-orm";
import { users } from "@workspace/db";
import { db as defaultDb } from "./db";
import { promoteNamePatch, cancelNamePatch, scheduledNameOf } from "./nameChangeSchedule";

type Database = typeof defaultDb;

export interface PromoteDeps {
  db?: Database;
  now?: Date;
  notify?(input: { userId: string; firstName: string; lastName: string }): Promise<void> | void;
  resync?(input: { userId: string; tier: number }): Promise<void> | void;
  onStaleSurface?(input: { userId: string; surface: string }): void;
  onCorrupt?(input: { userId: string }): void;
}

export interface PromoteResult {
  promoted: number;
  cleared: number;
}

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
        await db.update(users).set(cancelNamePatch()).where(eq(users.id, row.id));
        deps.onCorrupt?.({ userId: row.id });
        cleared += 1;
        continue;
      }

      const scheduled = scheduledNameOf(row)!;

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

      deps.onStaleSurface?.({ userId: row.id, surface: "virtual_accounts.account_name" });

      deps.onStaleSurface?.({ userId: row.id, surface: "virtual_cards.name_on_card" });

      await deps.notify?.({
        userId: row.id,
        firstName: scheduled.name.firstName,
        lastName: scheduled.name.lastName,
      });
      await deps.resync?.({ userId: row.id, tier: row.kycTier ?? 0 });
    } catch {
    }
  }

  return { promoted, cleared };
}
