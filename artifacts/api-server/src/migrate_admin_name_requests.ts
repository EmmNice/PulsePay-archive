import { pool } from "./db.js";

export function adminNameRequestCommands(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS admin_name_change_requests (
       id serial PRIMARY KEY,
       /* The staff member asking. No FK to users, matching profile_change_requests: a request is a
          historical record and must survive an account being removed. */
       user_id varchar NOT NULL,
       /* Their staff id at the time of asking, so the request is legible without a join even after
          the profile changes. */
       staff_id text,
       /* What they say it should be. Stored, and read from HERE on approval — never from the
          reviewer's request body, which is the rule that stops a reviewer approving one name and
          applying another. */
       requested_full_name text NOT NULL,
       /* What it was when they asked. Recorded rather than derived at approval time: the whole point
          of a review is that the decision is about a specific change, and a "from" that moves is not
          a change anybody approved. */
       previous_full_name text NOT NULL,
       /* Why. Required, because "correct my name" with no reason is not something a reviewer can
          weigh, and a wrong staff name is usually either a typo or a legal change — which need
          different evidence. */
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
