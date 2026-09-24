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
      const claim: any = await db.execute(sql`
        UPDATE card_webhook_events
        SET deferred_attempts = deferred_attempts + 1,
            next_attempt_at = now() + (${DEFERRED_EVENT_RETRY_SECONDS} || ' seconds')::interval
        WHERE id = ${row.id} AND deferred_attempts = ${row.deferred_attempts}
        RETURNING id
      `);
      if ((claim.rows ?? claim ?? []).length === 0) continue;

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
