import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { complianceSyncLogs, users } from "@workspace/db";
import { db } from "./db.js";

export interface PndState {
  restricted: boolean;
  since: Date | null;
  reason: string | null;
  appliedBy: string | null;
}

export async function pndStateFor(userId: string): Promise<PndState> {
  const [row] = await db
    .select({
      at: users.pndRestrictedAt,
      reason: users.pndReason,
      by: users.pndAppliedBy,
    })
    .from(users)
    .where(eq(users.id, userId));

  return {
    restricted: !!row?.at,
    since: row?.at ?? null,
    reason: row?.reason ?? null,
    appliedBy: row?.by ?? null,
  };
}

export const PND_CUSTOMER_MESSAGE =
  "Outgoing payments are on hold on this account while we complete a review. " +
  "Money can still be paid in. Please contact support@pulsepay.com.ng — they can tell you what is needed.";

export type PndOperation = "pnd_apply" | "pnd_lift";

export async function setPnd(args: {
  userId: string;
  restricted: boolean;
  reason: string;
  actorId: string;
  provider: string;
  accountNumber?: string | null;
}): Promise<{
  syncLogId: number | null;
  alreadyInState: boolean;
  cardsAffected: number;
}> {
  const written = await db.transaction(async (tx) => {
    const [changed] = await tx
      .update(users)
      .set(
        args.restricted
          ? {
              pndRestrictedAt: new Date(),
              pndReason: args.reason,
              pndAppliedBy: args.actorId,
              updatedAt: new Date(),
            }
          : {
              pndRestrictedAt: null,
              pndReason: null,
              pndAppliedBy: null,
              updatedAt: new Date(),
            },
      )
      .where(
        and(
          eq(users.id, args.userId),
          args.restricted ? isNull(users.pndRestrictedAt) : isNotNull(users.pndRestrictedAt),
        ),
      )
      .returning({ id: users.id });

    if (!changed) return { syncLogId: null, alreadyInState: true };

    const [logRow] = await tx
      .insert(complianceSyncLogs)
      .values({
        userId: args.userId,
        provider: args.provider,
        operation: args.restricted ? "pnd_apply" : "pnd_lift",
        detail: {
          reason: args.reason,
          accountNumber: args.accountNumber ?? null,
        },
        actorId: args.actorId,
      })
      .returning({ id: complianceSyncLogs.id });

    return { syncLogId: logRow?.id ?? null, alreadyInState: false };
  });

  if (written.alreadyInState) return { ...written, cardsAffected: 0 };

  let cardsAffected = 0;
  try {
    const lifecycle = await import("./cards/lifecycle.js");
    if (args.restricted) {
      const results = await lifecycle.freezeAllCardsForUser({
        userId: args.userId,
        actorType: "ADMIN",
        actorId: args.actorId,
        reason: "PND",
        note: `Post No Debit: ${args.reason}`,
      });
      cardsAffected = results.length;
    } else {
      const { and: andOp, eq: eqOp } = await import("drizzle-orm");
      const { virtualCards } = await import("@workspace/db");
      const frozenByPnd = await db
        .select({ cardId: virtualCards.cardId })
        .from(virtualCards)
        .where(andOp(eqOp(virtualCards.userId, args.userId), eqOp(virtualCards.freezeReason, "PND")));

      for (const card of frozenByPnd) {
        try {
          await lifecycle.transition({
            cardId: card.cardId,
            action: "UNFREEZE",
            actorType: "ADMIN",
            actorId: args.actorId,
            overridePolicy: true,
          });
          cardsAffected += 1;
        } catch (err) {
          console.error(
            `[PND] lifted for ${args.userId} but could not unfreeze ${card.cardId}: ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  } catch (err) {
    console.error(
      `[PND] ${args.restricted ? "applied" : "lifted"} for ${args.userId} but the card ` +
        `${args.restricted ? "freeze" : "unfreeze"} failed: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return { ...written, cardsAffected };
}

export async function pndCardsNeedingFreeze(limit = 200): Promise<
  Array<{ userId: string; cardId: string; status: string }>
> {
  const { virtualCards } = await import("@workspace/db");
  const { inArray } = await import("drizzle-orm");
  return db
    .select({
      userId: virtualCards.userId,
      cardId: virtualCards.cardId,
      status: virtualCards.status,
    })
    .from(virtualCards)
    .innerJoin(users, eq(users.id, virtualCards.userId))
    .where(
      and(
        isNotNull(users.pndRestrictedAt),
        inArray(virtualCards.status, ["active", "unfreeze_pending"]),
      ),
    )
    .limit(limit);
}

export type RestrictionSyncOutcome =
  | { status: "synced"; note: string }
  | { status: "retry"; error: string }
  | { status: "not_required"; note: string };

export interface RestrictionProvider {
  readonly name: string;
  supportsRestrictions(): boolean;
  applyRestriction(args: {
    userId: string;
    accountNumber: string | null;
    reason: string;
  }): Promise<RestrictionSyncOutcome>;
  liftRestriction(args: {
    userId: string;
    accountNumber: string | null;
  }): Promise<RestrictionSyncOutcome>;
}

export const psbRestrictionProvider: RestrictionProvider = {
  name: "psb",
  supportsRestrictions: () => false,
  async applyRestriction() {
    return {
      status: "not_required",
      note:
        "9PSB enforce no debit-only restriction and have confirmed PND is enforced by PulsePay. " +
        "Inbound credits are held in escrow, wallet debits are refused, and the customer's cards " +
        "are frozen. Nothing is outstanding with the bank.",
    };
  },
  async liftRestriction() {
    return {
      status: "not_required",
      note: "PND is enforced by PulsePay, so lifting it needs no action at 9PSB.",
    };
  },
};

const PROVIDERS: Record<string, RestrictionProvider> = {
  [psbRestrictionProvider.name]: psbRestrictionProvider,
};

export function restrictionProviderFor(name: string): RestrictionProvider | null {
  return PROVIDERS[name] ?? null;
}

export const RESTRICTION_BACKOFF_MS: readonly number[] = [60_000, 5 * 60_000, 30 * 60_000];
export const RESTRICTION_MAX_ATTEMPTS = RESTRICTION_BACKOFF_MS.length + 1;

export function nextRestrictionDelayMs(attempts: number): number | null {
  if (attempts < 1) return RESTRICTION_BACKOFF_MS[0];
  return RESTRICTION_BACKOFF_MS[attempts - 1] ?? null;
}

export interface SyncStats {
  claimed: number;
  synced: number;
  retrying: number;
  failed: number;
  notRequired: number;
}

export async function drainRestrictionSync(limit = 50): Promise<SyncStats> {
  const stats: SyncStats = { claimed: 0, synced: 0, retrying: 0, failed: 0, notRequired: 0 };

  const claimed = await db.execute(sql`
    UPDATE ${complianceSyncLogs}
       SET attempts = ${complianceSyncLogs.attempts} + 1,
           updated_at = now()
     WHERE id IN (
       SELECT id FROM ${complianceSyncLogs}
        WHERE status = 'pending'
          AND next_attempt_at <= now()
          AND operation IN ('pnd_apply', 'pnd_lift', 'restriction_apply', 'restriction_lift')
        ORDER BY next_attempt_at ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
     )
    RETURNING *
  `);

  const rows: any[] = Array.isArray(claimed) ? claimed : ((claimed as any)?.rows ?? []);
  if (rows.length === 0) return stats;
  stats.claimed = rows.length;

  for (const raw of rows) {
    const row = {
      id: raw.id as number,
      userId: (raw.userId ?? raw.user_id) as string,
      provider: raw.provider as string,
      operation: raw.operation as string,
      attempts: raw.attempts as number,
      detail: (raw.detail ?? {}) as { reason?: string; accountNumber?: string | null },
    };

    const provider = restrictionProviderFor(row.provider);
    let outcome: RestrictionSyncOutcome;

    if (!provider) {
      outcome = {
        status: "retry",
        error: `No restriction adapter registered for provider "${row.provider}".`,
      };
    } else {
      try {
        const isApply = row.operation === "pnd_apply" || row.operation === "restriction_apply";
        outcome = isApply
          ? await provider.applyRestriction({
              userId: row.userId,
              accountNumber: row.detail.accountNumber ?? null,
              reason: row.detail.reason ?? "compliance restriction",
            })
          : await provider.liftRestriction({
              userId: row.userId,
              accountNumber: row.detail.accountNumber ?? null,
            });
      } catch (err) {
        outcome = {
          status: "retry",
          error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
        };
      }
    }

    if (outcome.status === "synced") {
      stats.synced += 1;
      await db
        .update(complianceSyncLogs)
        .set({ status: "synced", syncedAt: new Date(), lastError: null, updatedAt: new Date() })
        .where(eq(complianceSyncLogs.id, row.id))
        .catch(() => {});
      continue;
    }

    if (outcome.status === "not_required") {
      stats.notRequired += 1;
      await db
        .update(complianceSyncLogs)
        .set({
          status: "not_required",
          syncedAt: new Date(),
          lastError: outcome.note.slice(0, 500),
          updatedAt: new Date(),
        })
        .where(eq(complianceSyncLogs.id, row.id))
        .catch(() => {});
      continue;
    }

    const delay = nextRestrictionDelayMs(row.attempts);
    if (delay === null || row.attempts >= RESTRICTION_MAX_ATTEMPTS) {
      stats.failed += 1;
      await db
        .update(complianceSyncLogs)
        .set({
          status: "failed",
          lastError: `${outcome.error} (gave up after ${row.attempts} attempt(s))`.slice(0, 500),
          updatedAt: new Date(),
        })
        .where(eq(complianceSyncLogs.id, row.id))
        .catch(() => {});
      console.error(
        `[PND] ${row.operation} for ${row.userId} FAILED at ${row.provider} — ${outcome.error}`,
      );
      continue;
    }

    stats.retrying += 1;
    await db
      .update(complianceSyncLogs)
      .set({
        nextAttemptAt: new Date(Date.now() + delay),
        lastError: outcome.error.slice(0, 500),
        updatedAt: new Date(),
      })
      .where(eq(complianceSyncLogs.id, row.id))
      .catch(() => {});
  }

  console.log(
    `[PND] restriction sync: ${stats.claimed} claimed, ${stats.synced} synced, ` +
      `${stats.retrying} retrying, ${stats.failed} failed, ${stats.notRequired} settled locally`,
  );
  return stats;
}
