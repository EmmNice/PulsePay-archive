/**
 * Replaying provider events that arrived before PulsePay had somewhere to put them.
 *
 * ## The defect this closes
 *
 * `POST /cards` returns, PulsePay INSERTs into `virtual_cards`, and the provider fires
 * `card.created` plus a `card.transaction` for the creation minimum. Those two things race, and
 * the webhook can win. When it did, the handler looked the card up, did not find it, and
 * returned `ignored` — a terminal status with no retry and nothing reading it.
 *
 * MEASURED, from `card_webhook_events` in production:
 *
 *   card_19LrkAY4mmCYwPAJ6qzz (USD)  webhook 17:19:35.283   row 17:19:35.369   webhook won by  86 ms  → DROPPED
 *   card_nHfPo6M13UmSuaT7hR8f (NGN)  webhook 19:32:42.182   row 19:32:41.967   row won by     214 ms  → recorded
 *
 * The USD card is $1.00 short in its ledger to this day and the NGN card is not. Identical
 * provider behaviour, opposite accounting outcome, decided by network timing. That is the
 * non-determinism this module removes.
 *
 * ## Why replay rather than "write the ledger row at creation"
 *
 * Recording the creation minimum ourselves at `POST /cards` time would look simpler and would
 * be wrong twice over. First, the provider's response to `POST /cards` does not carry the
 * funding transaction's id or reference, so the row would have no `provider_ref` — and
 * `provider_ref` is exactly what stops the webhook that follows from crediting the same dollar
 * again. Second, it would create a SECOND path that writes card credits, when the whole lesson
 * of this incident is that two paths for one movement is how the currencies drifted apart.
 *
 * So there stays exactly one writer — the webhook — and this module makes sure it gets a second
 * chance. Both currencies then take the same path for the same event, which is what
 * "deterministic" means here.
 *
 * ## Why it cannot double-credit
 *
 * Replay calls the same `processSwervEvent` with the same stored payload, and every money-moving
 * handler is already keyed on the provider's own identifier: `handleCardTransaction` returns
 * early when a row with that `provider_ref` exists, and `handleCardUpdated` refuses a balance
 * whose event time is older than `balance_synced_at`. Replaying a row that has since been
 * processed by a provider retry is therefore a no-op, not a second credit.
 */
import { sql } from "drizzle-orm";
import { db } from "../db";
import {
  DEFERRED_EVENT_MAX_ATTEMPTS,
  DEFERRED_EVENT_RETRY_SECONDS,
  finishEvent,
  processSwervEvent,
} from "../webhooks/swervWebhook";
import { logSecurityEvent } from "../securityTelemetry";

export interface DeferredReplaySummary {
  examined: number;
  replayed: number;
  stillWaiting: number;
  expired: number;
  errors: number;
}

interface DeferredRow {
  id: number;
  event_key: string;
  event_type: string;
  card_id: string | null;
  raw_payload: any;
  deferred_attempts: number;
}

/**
 * Replay every deferred event whose retry is due.
 *
 * Claims each row by bumping `deferred_attempts` with a compare-and-set on the value it read,
 * so two concurrent sweeps cannot both replay the same event. Same technique as the funding
 * reconciler's `attempts` guard, for the same reason: this runs on a schedule and more than one
 * instance may be up.
 */
export async function replayDeferredCardEvents(): Promise<DeferredReplaySummary> {
  const summary: DeferredReplaySummary = {
    examined: 0,
    replayed: 0,
    stillWaiting: 0,
    expired: 0,
    errors: 0,
  };

  const due: any = await db.execute(sql`
    SELECT id, event_key, event_type, card_id, raw_payload, deferred_attempts
    FROM card_webhook_events
    WHERE process_status = 'deferred'
      AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    ORDER BY received_at
    LIMIT 200
  `);
  const rows: DeferredRow[] = due.rows ?? due ?? [];

  for (const row of rows) {
    summary.examined += 1;
    try {
      // ── Claim, so a concurrent sweep cannot replay this same event ─────────
      const claim: any = await db.execute(sql`
        UPDATE card_webhook_events
        SET deferred_attempts = deferred_attempts + 1,
            next_attempt_at = now() + (${DEFERRED_EVENT_RETRY_SECONDS} || ' seconds')::interval
        WHERE id = ${row.id} AND deferred_attempts = ${row.deferred_attempts}
        RETURNING id
      `);
      if ((claim.rows ?? claim ?? []).length === 0) continue;

      /*
       * Out of attempts. Give up LOUDLY.
       *
       * At this point either the card genuinely belongs to somebody else's environment sharing
       * this provider business — the ordinary case, and harmless — or a real provider money
       * movement exists that PulsePay has no record of. This code cannot tell those apart, so
       * it says so and leaves the drift detector as the backstop. It does NOT invent a ledger
       * row for a card it cannot identify.
       */
      if (row.deferred_attempts + 1 > DEFERRED_EVENT_MAX_ATTEMPTS) {
        await finishEvent(
          row.event_key,
          "ignored",
          `deferred ${row.deferred_attempts + 1} times and the card never appeared — abandoned`,
        );
        summary.expired += 1;
        const data = row.raw_payload?.data ?? {};
        await logSecurityEvent("card_webhook_deferred_expired", {
          severity: "high",
          endpoint: "cards/deferredCardEvents",
          details:
            `${row.event_type} for card ${row.card_id ?? "unknown"} was retried ` +
            `${DEFERRED_EVENT_MAX_ATTEMPTS} times and the card is still not in virtual_cards. ` +
            `Provider transaction ${data.transaction_id ?? "none"}, reference ` +
            `${data.reference ?? "none"}, amount ${data.amount ?? "none"} ` +
            `${data.currency ?? ""} (${data.category ?? "no category"}). If this card IS ours, a ` +
            `provider movement has gone unrecorded and the balance-drift detector is now the ` +
            `only thing watching it.`,
        }).catch(() => {});
        continue;
      }

      // ── Try again, through the SAME dispatcher the live webhook uses ───────
      const outcome = await processSwervEvent(row.event_type, row.raw_payload ?? {});
      if (outcome.status === "deferred") {
        summary.stillWaiting += 1;
        continue;
      }
      await finishEvent(
        row.event_key,
        outcome.status,
        `replayed after ${row.deferred_attempts + 1} deferral(s): ${outcome.note ?? outcome.status}`,
      );
      summary.replayed += 1;
      console.log(
        `[DeferredCardEvents] ${row.event_type} ${row.event_key} replayed → ${outcome.status}` +
          `${outcome.note ? ` (${outcome.note})` : ""}`,
      );
    } catch (e: any) {
      summary.errors += 1;
      console.error(`[DeferredCardEvents] error on row ${row.id}:`, e?.message);
    }
  }

  if (summary.examined > 0) {
    console.log(
      `[DeferredCardEvents] examined ${summary.examined}: replayed ${summary.replayed}, ` +
        `still waiting ${summary.stillWaiting}, abandoned ${summary.expired}, errors ${summary.errors}.`,
    );
  }
  return summary;
}
