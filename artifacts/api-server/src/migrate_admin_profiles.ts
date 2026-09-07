/**
 * Admin staff IDs, and the audit columns that carry them.
 * ─────────────────────────────────────────────────────────────────────────────
 * Creates `admin_profiles`, adds `log_id` and `admin_staff_id` to `admin_audit_logs`, and backfills
 * both — because a compliance control that only applies to records created after it shipped is not
 * a control, it is a start date.
 *
 * ## The backfill is the interesting half
 *
 * Admins already exist. If `admin_profiles` only gains rows when somebody is invited from now on,
 * then every current operator — including the super-admin who does the most consequential work —
 * acts with no staff ID, and their audit lines stay anonymous for ever. So existing admins are given
 * profiles here, with:
 *
 *   `full_name`        from `users.first_name`/`last_name`, falling back to the email local part
 *                      rather than to a placeholder. A row reading "Admin" identifies nobody.
 *   `corporate_email`  their existing login email.
 *   `department`       `UNASSIGNED` — honestly. Guessing "COMPLIANCE" from a boolean flag would put
 *                      a fabricated fact into a staffing record; `UNASSIGNED` says "nobody has set
 *                      this", which is true, and the console shows it as needing attention.
 *   `role_id`          derived from the privilege booleans, which IS knowable.
 *
 * Staff IDs are issued in a deterministic order — by `created_at`, oldest first — so the earliest
 * admin gets the lowest number. Numbering them by whatever order Postgres happened to return would
 * make the ids meaningless as a record of who joined when, and would differ between environments.
 *
 * ## Idempotent, like every migration here
 *
 * `CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, and the backfill inserts skip anybody who
 * already has a profile. Running it on every boot for ever does nothing after the first time.
 *
 * ## The format changed after this first shipped
 *
 * Ids were `PP-2026-0001` — a per-year sequence. They are now `PP0234`, drawn at random, because a
 * sequence publishes facts nobody asked it to publish: `0001` says "first admin ever hired", the gap
 * between two ids counts the hires between them, and the embedded year dates every officer on sight.
 * Staff IDs appear in review queues and compliance exports, so that is organisational information
 * leaking through an identifier.
 *
 * `renumberLegacyStaffIds` below migrates the ids that were already issued, and keeps the old ones.
 */
import { pool } from "./db";
import { generateStaffId, isCurrentStaffId, isLegacyStaffId } from "./admin/staffId";

export function adminProfileCommands(): string[] {
  return [
    `
    CREATE TABLE IF NOT EXISTS admin_profiles (
      id serial PRIMARY KEY,
      staff_id text NOT NULL,
      user_id varchar NOT NULL REFERENCES users(id),
      full_name text NOT NULL,
      corporate_email text NOT NULL,
      department text NOT NULL,
      status text NOT NULL DEFAULT 'ACTIVE',
      role_id text NOT NULL,
      created_by_staff_id text,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    `,
    /*
     * Ids this officer used to hold. Added separately because the table already exists in
     * production — see `renumberLegacyStaffIds` for what fills it and why the old ids must survive.
     */
    `ALTER TABLE admin_profiles ADD COLUMN IF NOT EXISTS previous_staff_ids jsonb NOT NULL DEFAULT '[]'::jsonb;`,
    /*
     * One staff ID for ever, one profile per admin.
     *
     * Both are UNIQUE rather than merely indexed, and the staff-ID one is what makes concurrent
     * allocation safe: `allocateStaffId` reads the highest issued number and inserts, and if two
     * invitations are accepted in the same instant the loser hits this constraint and retries
     * instead of quietly sharing an identity with the winner in the audit trail.
     */
    `CREATE UNIQUE INDEX IF NOT EXISTS admin_profiles_staff_id_idx ON admin_profiles (staff_id);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS admin_profiles_user_id_idx ON admin_profiles (user_id);`,
    `CREATE INDEX IF NOT EXISTS admin_profiles_status_idx ON admin_profiles (status);`,
    `CREATE INDEX IF NOT EXISTS admin_profiles_department_idx ON admin_profiles (department);`,

    /*
     * ── The audit columns ─────────────────────────────────────────────────────
     *
     * Separate ADD COLUMNs rather than edits to a CREATE TABLE, because `admin_audit_logs` already
     * exists in production and a change to its CREATE is a no-op there.
     *
     * `admin_staff_id` is NULLABLE and stays that way. Rows written before staff IDs existed have
     * none, and the only way to give them one would be to infer it from `admin_id` — which is
     * exactly the sort of retroactive edit an immutable audit table exists to prevent. A null here
     * reads as "this predates staff IDs", which is the truth.
     */
    `ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS log_id uuid DEFAULT gen_random_uuid();`,
    `ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS admin_staff_id text;`,
    /*
     * Backfill `log_id` for rows written before the column existed.
     *
     * This is not a retroactive edit of evidence — it assigns a name to a line that already exists
     * and says nothing about who did what. Without it those rows cannot be cited in a report, which
     * is the one thing a log id is for. Scoped to nulls so it is idempotent.
     */
    `UPDATE admin_audit_logs SET log_id = gen_random_uuid() WHERE log_id IS NULL;`,
    `CREATE UNIQUE INDEX IF NOT EXISTS admin_audit_logs_log_id_idx ON admin_audit_logs (log_id);`,
    /*
     * The index a compliance query actually uses: "every action by this officer, newest first".
     * Without it, filtering an append-only table by staff ID is a full scan — the same shape of
     * problem that made the security queue unloadable.
     */
    `CREATE INDEX IF NOT EXISTS admin_audit_logs_staff_id_idx ON admin_audit_logs (admin_staff_id, created_at DESC);`,

    /*
     * ── Staffing details on the invitation ────────────────────────────────────
     *
     * The department and the staffing name are set by the super-admin who issues the invite, not by
     * the person accepting it — a compliance record is issued by the organisation, and somebody
     * putting themselves in "EXECUTIVE" on a signup form is not a control.
     *
     * Nullable, because the table already has rows. The create route requires both, so every NEW
     * invitation carries them; an old pending invitation without them is refused at accept time with
     * a message telling the invitee to ask for a fresh link, which is better than minting an admin
     * with no staffing record.
     */
    `ALTER TABLE admin_invites ADD COLUMN IF NOT EXISTS full_name text;`,
    `ALTER TABLE admin_invites ADD COLUMN IF NOT EXISTS department text;`,
  ];
}

/** A privilege snapshot for the staffing record. Mirrors `adminRoleOf` in routes.ts. */
function roleIdFor(row: {
  is_super_admin?: boolean | null;
  is_finance_admin?: boolean | null;
  is_compliance_admin?: boolean | null;
  is_support_admin?: boolean | null;
  is_card_admin?: boolean | null;
  is_admin?: boolean | null;
}): string {
  if (row.is_super_admin) return "SUPER_ADMIN";
  if (row.is_finance_admin) return "FINANCE";
  if (row.is_compliance_admin) return "COMPLIANCE";
  if (row.is_support_admin) return "SUPPORT";
  if (row.is_card_admin) return "CARD";
  if (row.is_admin) return "ADMIN";
  return "ADMIN";
}

/**
 * A usable full name from a customer-shaped row.
 *
 * Falls back to the email local part rather than to "Admin". The point of the name is that a staff ID
 * resolves to a person, and a column full of "Admin" resolves to nobody — it would be a NOT NULL
 * constraint satisfied without the field ever being filled in.
 */
function fullNameFor(row: {
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
}): string {
  const parts = [row.first_name, row.last_name].map((p) => String(p ?? "").trim()).filter(Boolean);
  if (parts.length) return parts.join(" ").slice(0, 120);
  const local = String(row.email ?? "").split("@")[0]?.trim();
  if (local) return local.slice(0, 120);
  return "Unnamed admin";
}

export interface AdminProfileMigrationResult {
  /** Admins that already had a profile. */
  existing: number;
  /** Profiles created by this run. */
  backfilled: number;
  /** Staff IDs stamped onto audit rows that could be attributed. */
  auditRowsAttributed: number;
  /** Profiles moved off the old `PP-YYYY-NNNN` format onto `PP0234`. */
  renumbered: number;
}

export async function runAdminProfileMigration(): Promise<AdminProfileMigrationResult> {
  for (const sql of adminProfileCommands()) {
    await pool.query(sql);
  }

  /*
   * Every admin, oldest first, so staff-ID order records join order.
   *
   * `is_admin OR is_super_admin` is the same test the admin gate applies. A sub-admin flag with
   * `is_admin = false` is a real inconsistency the security audit already reports, and it must not
   * silently acquire a staff ID here — that would make a misconfigured account look like a
   * deliberately registered one.
   */
  const admins = await pool.query(
    `SELECT id, email, first_name, last_name, created_at,
            is_admin, is_super_admin, is_finance_admin, is_compliance_admin,
            is_support_admin, is_card_admin
       FROM users
      WHERE is_admin = true OR is_super_admin = true
      ORDER BY created_at ASC NULLS LAST, id ASC`,
  );

  const issued = await pool.query(
    `SELECT staff_id, user_id, previous_staff_ids FROM admin_profiles`,
  );
  const haveProfile = new Set<string>(issued.rows.map((r: any) => String(r.user_id)));
  /*
   * Every id already issued, so a fresh draw cannot land on one.
   *
   * Includes ids each profile has RETIRED, not just its current one. A retired id is still in the
   * audit trail naming real actions, so reissuing it would put two officers behind one identity in
   * a table that cannot be corrected.
   */
  const taken = new Set<string>();
  for (const row of issued.rows as any[]) {
    if (row.staff_id) taken.add(String(row.staff_id));
    const prev = Array.isArray(row.previous_staff_ids) ? row.previous_staff_ids : [];
    for (const p of prev) if (p) taken.add(String(p));
  }
  /*
   * And the trail itself. `.catch` so a restricted table degrades to profile-only rather than
   * blocking the boot — weaker, and still correct unless a profile has been deleted by hand.
   */
  await pool
    .query(`SELECT DISTINCT admin_staff_id FROM admin_audit_logs WHERE admin_staff_id IS NOT NULL`)
    .then((r) => {
      for (const row of r.rows as any[]) if (row.admin_staff_id) taken.add(String(row.admin_staff_id));
    })
    .catch((err: any) =>
      console.error(`[AdminProfiles] could not read issued ids from the trail: ${err?.message}`),
    );

  let backfilled = 0;
  let existing = 0;

  for (const row of admins.rows as any[]) {
    if (haveProfile.has(String(row.id))) {
      existing += 1;
      continue;
    }

    /*
     * A random id, drawn against every id ever issued.
     *
     * This used to derive the id from the admin's own `created_at`, so the backfill recorded join
     * order. That was the point of a sequence and is gone with it — an id no longer encodes when
     * somebody joined, which is exactly what was asked for. `created_at` is still on the `users` row
     * for anybody who needs the date.
     */
    let staffId: string;
    try {
      staffId = generateStaffId(taken);
    } catch (err: any) {
      console.error(
        `[AdminProfiles] could not draw a staff ID for ${row.email ?? row.id}: ${err?.message}`,
      );
      continue;
    }
    /*
     * ON CONFLICT DO NOTHING on both unique indexes.
     *
     * Two boots racing each other would otherwise fail the whole migration on a duplicate, and a
     * migration that cannot survive being run twice at once is a migration that eventually blocks a
     * deploy. `haveProfile` already skips the common case; this covers the race.
     */
    const inserted = await pool.query(
      `INSERT INTO admin_profiles
         (staff_id, user_id, full_name, corporate_email, department, status, role_id)
       VALUES ($1, $2, $3, $4, 'UNASSIGNED', 'ACTIVE', $5)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [staffId, row.id, fullNameFor(row), String(row.email ?? "").trim() || `${row.id}@unknown`, roleIdFor(row)],
    );
    if (inserted.rows.length > 0) {
      taken.add(staffId);
      backfilled += 1;
    } else {
      existing += 1;
    }
  }

  /*
   * ── Attribute the audit rows we can, and only those ───────────────────────
   *
   * Existing rows carry `admin_id` (the `users.id`), so where a profile now exists for that id the
   * officer IS known and the staff ID can be filled in. This is not rewriting history: it adds a
   * second name for an actor the row already names, and the `admin_id` it is derived from is
   * untouched and still auditable.
   *
   * Rows whose `admin_id` matches no profile keep a NULL staff ID. That is the honest outcome — the
   * alternative is inventing an attribution, in the one table that exists to be trustworthy.
   *
   * `admin_audit_logs` is UPDATE-blocked by a trigger (see migrate_fraud.ts), so this runs with the
   * guard lifted for the duration and restores it immediately. Ordering matters: the fraud migration
   * installs that trigger, so this must run after it.
   */
  const attributed = await pool.query(
    `
    DO $$
    BEGIN
      ALTER TABLE admin_audit_logs DISABLE TRIGGER USER;
      UPDATE admin_audit_logs a
         SET admin_staff_id = p.staff_id
        FROM admin_profiles p
       WHERE a.admin_id = p.user_id
         AND a.admin_staff_id IS NULL;
      ALTER TABLE admin_audit_logs ENABLE TRIGGER USER;
    END $$;
    `,
  ).then(
    async () => {
      const c = await pool.query(
        `SELECT count(*)::int AS n FROM admin_audit_logs WHERE admin_staff_id IS NOT NULL`,
      );
      return Number(c.rows[0]?.n ?? 0);
    },
    (err: any) => {
      /*
       * Non-fatal, and loud. Failing the boot because historical rows could not be annotated would
       * take the platform down for a cosmetic improvement to old records — while every NEW row is
       * written with its staff ID directly and needs none of this.
       */
      console.error(`[AdminProfiles] could not attribute historical audit rows: ${err?.message}`);
      return 0;
    },
  );

  const renumbered = await renumberLegacyStaffIds();

  console.log(
    `[AdminProfiles] ${existing} existing, ${backfilled} backfilled, ${attributed} audit rows ` +
      `attributed, ${renumbered} renumbered`,
  );
  return { existing, backfilled, auditRowsAttributed: attributed, renumbered };
}

/**
 * Move ids already issued in the old `PP-YYYY-NNNN` shape onto the new `PP0234` one.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why the old id is kept rather than replaced
 *
 * `admin_audit_logs` is append-only and UPDATE-blocked by a database trigger. Rows written under a
 * legacy id still carry it, and those rows are EVIDENCE: they name the officer who took an action at
 * the time they took it. Rewriting them so they match a cosmetic decision made afterwards would be
 * editing an audit trail — the exact thing the trigger exists to prevent, and it is not lifted here.
 *
 * The migration that runs above does lift it, for a different and much narrower purpose: filling a
 * NULL. Adding a name to an actor a row already identifies by uuid is not the same operation as
 * overwriting a name that is already there, and only the first is defensible.
 *
 * So the old id goes into `previous_staff_ids`, which does two jobs:
 *
 *   - an audit line reading `PP-2026-0001` still resolves to a person;
 *   - allocation reads the column, so `PP-2026-0001` is never handed to a new colleague — which
 *     would make that officer's history ambiguous between two people.
 *
 * ## Idempotent
 *
 * Only rows whose `staff_id` is a LEGACY id are touched. After the first run there are none, so this
 * does nothing on every subsequent boot. A row already in the new shape is never redrawn — an id
 * that has been read out over the phone and pasted into tickets must not change again.
 */
export async function renumberLegacyStaffIds(): Promise<number> {
  const rows = await pool
    .query(`SELECT id, staff_id, previous_staff_ids FROM admin_profiles`)
    .catch((err: any) => {
      console.error(`[AdminProfiles] could not read profiles to renumber: ${err?.message}`);
      return { rows: [] as any[] };
    });

  const legacy = (rows.rows as any[]).filter((r) => isLegacyStaffId(String(r.staff_id)));
  if (!legacy.length) return 0;

  /*
   * The full taken set, including the legacy ids being retired right now. A new draw must not land
   * on one of them, and must not land on another profile's current id either.
   */
  const taken = new Set<string>();
  for (const r of rows.rows as any[]) {
    if (r.staff_id) taken.add(String(r.staff_id));
    const prev = Array.isArray(r.previous_staff_ids) ? r.previous_staff_ids : [];
    for (const p of prev) if (p) taken.add(String(p));
  }
  await pool
    .query(`SELECT DISTINCT admin_staff_id FROM admin_audit_logs WHERE admin_staff_id IS NOT NULL`)
    .then((r) => {
      for (const row of r.rows as any[]) if (row.admin_staff_id) taken.add(String(row.admin_staff_id));
    })
    .catch(() => undefined);

  let moved = 0;
  for (const row of legacy) {
    const old = String(row.staff_id);
    let next: string;
    try {
      next = generateStaffId(taken);
    } catch (err: any) {
      console.error(`[AdminProfiles] could not draw a replacement for ${old}: ${err?.message}`);
      continue;
    }
    if (!isCurrentStaffId(next)) {
      // Belt and braces: a draw that is not in the new shape would corrupt the column it writes to.
      console.error(`[AdminProfiles] refusing to write "${next}" — not a current-format staff ID`);
      continue;
    }

    /*
     * The old id is appended, not replaced. A profile can in principle have been renumbered before
     * (it cannot today, but a future format change would use this same column), so the array grows
     * rather than being overwritten — losing an id from it would let allocation reissue it.
     *
     * `WHERE staff_id = $2` rather than by row id, so two boots racing each other cannot both
     * renumber the same profile: the second one matches nothing and moves on.
     */
    const updated = await pool
      .query(
        `UPDATE admin_profiles
            SET staff_id = $1,
                previous_staff_ids = COALESCE(previous_staff_ids, '[]'::jsonb) || to_jsonb($2::text),
                updated_at = now()
          WHERE staff_id = $2
          RETURNING id`,
        [next, old],
      )
      .catch((err: any) => {
        console.error(`[AdminProfiles] could not renumber ${old}: ${err?.message}`);
        return { rows: [] as any[] };
      });

    if (updated.rows.length > 0) {
      taken.add(next);
      moved += 1;
      console.log(`[AdminProfiles] ${old} → ${next} (old id kept, so its audit lines still resolve)`);
    }
  }

  /*
   * `created_by_staff_id` points at whoever issued each profile, and a renumbered issuer would leave
   * it dangling. Repointed through `previous_staff_ids` so the console can still name the person who
   * created an account. This is a staffing cross-reference, not an audit row — it is a pointer to a
   * live record, and a pointer that no longer resolves is simply broken.
   */
  await pool
    .query(
      `UPDATE admin_profiles c
          SET created_by_staff_id = p.staff_id
         FROM admin_profiles p
        WHERE c.created_by_staff_id IS NOT NULL
          AND c.created_by_staff_id <> p.staff_id
          AND p.previous_staff_ids @> to_jsonb(c.created_by_staff_id::text)`,
    )
    .catch((err: any) =>
      console.error(`[AdminProfiles] could not repoint created_by_staff_id: ${err?.message}`),
    );

  return moved;
}
