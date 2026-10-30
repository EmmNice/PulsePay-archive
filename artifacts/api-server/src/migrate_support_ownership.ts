import { pool } from "./db.js";

/*
 * Case ownership for staff-console agents.
 *
 * Agents sign in with staff accounts, whose ids live in staff_accounts, not users. The old foreign
 * key from assigned_to_admin_id to users.id made "Take this case" impossible for them, so it goes.
 * The holder's name is stored beside the id so the queue can show who has a case without a join
 * across two identity tables.
 *
 * customer_uploads_open is set by an agent who needs a file from the customer. While it is true the
 * customer sees an upload button on their case. customer_uploads_locked records that an agent closed
 * them, which overrides the short window after a new report.
 *
 * department routes a case or live chat to a team (see support/departments.ts).
 */
export function supportOwnershipCommands(): string[] {
  return [
    `DO $$
     DECLARE c text;
     BEGIN
       FOR c IN
         SELECT con.conname
           FROM pg_constraint con
           JOIN pg_attribute att
             ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
          WHERE con.conrelid = 'support_tickets'::regclass
            AND con.contype = 'f'
            AND att.attname = 'assigned_to_admin_id'
       LOOP
         EXECUTE format('ALTER TABLE support_tickets DROP CONSTRAINT %I', c);
       END LOOP;
     END $$;`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS assigned_to_name text;`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS assigned_at timestamp;`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS customer_uploads_open boolean NOT NULL DEFAULT false;`,
    // Set when an agent closes uploads, so a closed case stays closed even while the report is new.
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS customer_uploads_locked boolean NOT NULL DEFAULT false;`,
    // The department a case or chat is with. NULL is Customer Support.
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS department text;`,
    `CREATE INDEX IF NOT EXISTS idx_support_tickets_department ON support_tickets (department);`,
    `DO $$ BEGIN
       IF to_regclass('support_chat_sessions') IS NOT NULL THEN
         ALTER TABLE support_chat_sessions ADD COLUMN IF NOT EXISTS department text;
       END IF;
     END $$;`,
  ];
}

export async function runSupportOwnershipMigration(): Promise<void> {
  for (const sql of supportOwnershipCommands()) {
    await pool.query(sql);
  }
}
