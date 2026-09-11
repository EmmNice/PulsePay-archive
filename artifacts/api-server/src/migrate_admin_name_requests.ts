/**
 * A staff member asks for their name to be corrected; a super admin decides.
 *
 * WHY THIS TABLE EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * Because until now a staff member did not have to ask. `PATCH /api/auth/profile` carried an explicit
 * exemption — `const nameEditAllowed = callerIsAdmin || currentUser.allowNameEdit;` — with a comment
 * above it reading "Admin editing their own profile: name always allowed". Every control built around
 * a name applied to customers and was waived for the people whose names appear in the audit trail.
 *
 * That exemption is gone, and this is the door it leaves open in its place. A staff member with a
 * genuinely wrong name — misspelled at invite time, or legally changed — needs a route that is not
 * "ask an engineer to run an UPDATE".
 *
 * WHY NOT REUSE `profile_change_requests`
 * ─────────────────────────────────────────────────────────────────────────────
 * It was the obvious candidate and it is the wrong one, for three specific reasons:
 *
 *   1. **Its reviewer is a COMPLIANCE admin.** Pointing staff at a queue their own colleagues review
 *      is inviting the self-approval this lock-down exists to prevent — and that table has no
 *      requester-is-not-reviewer check at all.
 *   2. **It writes `users.*` only.** A staff name lives in two places: `users.firstName/lastName` and
 *      `admin_profiles.full_name`, which is what audit lines resolve to. `approvedPatch` knows nothing
 *      about the second, so approving through it would leave the two names disagreeing — which is
 *      worse than either being wrong, because now the audit trail and the profile page differ.
 *   3. **It has a partial unique index allowing ONE in-flight request per user.** A staff member is
 *      also a customer of this platform; sharing that constraint would mean a pending staff-name
 *      correction blocked them from filing a personal one, for reasons no screen could explain.
 *
 * Its SHAPE is copied faithfully — pending row, reviewer decision, mandatory rejection note, values
 * read from the stored row and never from the reviewer's body. Only the table and the gate differ.
 *
 * WHAT IS DELIBERATELY NOT HERE
 * ─────────────────────────────────────────────────────────────────────────────
 * No `department` or `role` request. Those are assignments, not corrections: a staff member does not
 * have a "real" department the way they have a real name, and there is nothing for them to be the
 * authority on. They are already super-admin-only through `PATCH /api/admin/staff/:userId`, and adding
 * a request path would only create a channel for asking to be promoted.
 *
 * Additive and idempotent, so it is safe on every boot.
 */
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

    /* The vocabulary, enforced by the database rather than by hope. */
    `DO $$ BEGIN
       ALTER TABLE admin_name_change_requests
         ADD CONSTRAINT admin_name_request_status_known
         CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN'));
     EXCEPTION WHEN duplicate_object THEN NULL; END $$;`,

    /*
     * One in flight per staff member.
     *
     * Partial, so decided requests accumulate as history and do not block the next one. Without it a
     * staff member could file five requests and a reviewer would have to work out which one is
     * current — and approving two would apply two names in an order nobody chose.
     */
    `CREATE UNIQUE INDEX IF NOT EXISTS admin_name_request_one_pending_idx
       ON admin_name_change_requests (user_id)
       WHERE status = 'PENDING';`,

    /* The reviewer's queue: oldest first, pending only. */
    `CREATE INDEX IF NOT EXISTS admin_name_request_queue_idx
       ON admin_name_change_requests (created_at)
       WHERE status = 'PENDING';`,

    /*
     * ── THE LOCK ITSELF ──────────────────────────────────────────────────────
     *
     * `name_locked_at` on the staffing record. Null means the account has never signed in, so the name
     * captured at invite acceptance can still be corrected by its owner; set means it is fixed and a
     * change needs a request.
     *
     * Stamped at first sign-in rather than at invite acceptance, because the invitee types their own
     * name on the acceptance form and a typo caught immediately should not need a super admin.
     *
     * Backfilled to `now()` for every EXISTING profile, and that direction is deliberate: leaving them
     * null would unlock every current staff member exactly once, which is the opposite of shipping a
     * lock. A genuinely wrong existing name goes through the request queue like any other.
     */
    `ALTER TABLE admin_profiles ADD COLUMN IF NOT EXISTS name_locked_at timestamp;`,
    `UPDATE admin_profiles SET name_locked_at = now() WHERE name_locked_at IS NULL;`,
  ];
}

export async function runAdminNameRequestMigration(): Promise<void> {
  for (const sql of adminNameRequestCommands()) {
    await pool.query(sql);
  }
}
