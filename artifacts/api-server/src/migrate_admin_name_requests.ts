import { pool } from "./db.js";

export function adminNameRequestCommands(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS admin_name_change_requests (
       id serial PRIMARY KEY,
       /* The staff member asking. No FK to users, matching profile_change_requests, so the
          request survives the account being removed. */
       user_id varchar NOT NULL,
       /* Staff id at the time of asking, readable without a join after the profile changes. */
       staff_id text,
       /* Approval applies this value, never one from the reviewer's request body. */
       requested_full_name text NOT NULL,
       /* Recorded when asked, so the approved change has a fixed "from" value. */
       previous_full_name text NOT NULL,
       /* Required. A typo and a legal name change need different evidence. */
       reason text NOT NULL,
       status text NOT NULL DEFAULT 'PENDING',
       review_note text,
       reviewed_by varchar,
       reviewed_at timestamp,
       created_at timestamp NOT NULL DEFAULT now(),
       updated_at timestamp NOT NULL DEFAULT now()
     );`,

    `DO $$ BEGIN
       ALTER TABLE admin_name_change_requests
         ADD CONSTRAINT admin_name_request_status_known
         CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN'));
     EXCEPTION WHEN duplicate_object THEN NULL; END $$;`,

    `CREATE UNIQUE INDEX IF NOT EXISTS admin_name_request_one_pending_idx
       ON admin_name_change_requests (user_id)
       WHERE status = 'PENDING';`,

    `CREATE INDEX IF NOT EXISTS admin_name_request_queue_idx
       ON admin_name_change_requests (created_at)
       WHERE status = 'PENDING';`,

    `ALTER TABLE admin_profiles ADD COLUMN IF NOT EXISTS name_locked_at timestamp;`,
    `UPDATE admin_profiles SET name_locked_at = now() WHERE name_locked_at IS NULL;`,
  ];
}

export async function runAdminNameRequestMigration(): Promise<void> {
  for (const sql of adminNameRequestCommands()) {
    await pool.query(sql);
  }
}
