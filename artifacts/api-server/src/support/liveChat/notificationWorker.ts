import crypto from "crypto";

import { pool } from "../../db.js";
import { writeNotificationRecords } from "../../notifications/notifyUser.js";

export interface SupportNotificationDrainResult {
  considered: number;
  delivered: number;
  failed: number;
}

/**
 * Delivers support notification intents with the in-app row, push outbox row, and intent state in
 * one transaction. A crash rolls all three back; a competing replica cannot claim the locked row.
 */
export async function drainSupportNotificationIntents(limit = 50): Promise<SupportNotificationDrainResult> {
  const result = { considered: 0, delivered: 0, failed: 0 };
  for (let i = 0; i < limit; i += 1) {
    const client = await pool.connect();
    let intent: any = null;
    try {
      await client.query("BEGIN");
      const selected = await client.query(
        `SELECT * FROM support_notification_intents
          WHERE state <> 'DELIVERED' AND next_attempt_at <= now()
            AND (state = 'PENDING' OR claimed_at IS NULL OR claimed_at < now() - interval '2 minutes')
          ORDER BY next_attempt_at, id
          LIMIT 1 FOR UPDATE SKIP LOCKED`,
      );
      intent = selected.rows[0];
      if (!intent) {
        await client.query("COMMIT");
        return result;
      }
      result.considered += 1;
      const claimId = crypto.randomUUID();
      await client.query(
        `UPDATE support_notification_intents
            SET state='PROCESSING', claim_id=$2, claimed_at=now(), attempts=attempts+1, updated_at=now()
          WHERE id=$1`,
        [intent.id, claimId],
      );
      await writeNotificationRecords(client, {
        userId: intent.user_id,
        title: intent.title,
        body: intent.body,
        type: intent.notification_type,
        channelId: intent.channel_id,
        data: intent.data ?? {},
        actionType: intent.action_type,
        actionTarget: intent.action_target,
        actionLabel: intent.action_label,
        dedupeKey: intent.dedupe_key,
        broadcastId: intent.dedupe_key,
      });
      await client.query(
        `UPDATE support_notification_intents
            SET state='DELIVERED', delivered_at=now(), claim_id=NULL, claimed_at=NULL,
                last_error=NULL, updated_at=now()
          WHERE id=$1 AND claim_id=$2`,
        [intent.id, claimId],
      );
      await client.query("COMMIT");
      result.delivered += 1;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      result.failed += 1;
      if (intent?.id) {
        const message = String(error instanceof Error ? error.message : error).slice(0, 1000);
        await pool.query(
          `UPDATE support_notification_intents
              SET state='PENDING', claim_id=NULL, claimed_at=NULL, last_error=$2,
                  next_attempt_at=now() + (LEAST(attempts, 10) * interval '15 seconds'), updated_at=now()
            WHERE id=$1 AND state <> 'DELIVERED'`,
          [intent.id, message],
        ).catch(() => {});
      }
      return result;
    } finally {
      client.release();
    }
  }
  return result;
}
