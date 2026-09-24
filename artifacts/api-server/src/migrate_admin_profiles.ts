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
    `ALTER TABLE admin_profiles ADD COLUMN IF NOT EXISTS previous_staff_ids jsonb NOT NULL DEFAULT '[]'::jsonb;`,
    `CREATE UNIQUE INDEX IF NOT EXISTS admin_profiles_staff_id_idx ON admin_profiles (staff_id);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS admin_profiles_user_id_idx ON admin_profiles (user_id);`,
    `CREATE INDEX IF NOT EXISTS admin_profiles_status_idx ON admin_profiles (status);`,
    `CREATE INDEX IF NOT EXISTS admin_profiles_department_idx ON admin_profiles (department);`,

    `ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS log_id uuid DEFAULT gen_random_uuid();`,
    `ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS admin_staff_id text;`,
    `UPDATE admin_audit_logs SET log_id = gen_random_uuid() WHERE log_id IS NULL;`,
    `CREATE UNIQUE INDEX IF NOT EXISTS admin_audit_logs_log_id_idx ON admin_audit_logs (log_id);`,
    `CREATE INDEX IF NOT EXISTS admin_audit_logs_staff_id_idx ON admin_audit_logs (admin_staff_id, created_at DESC);`,

    `ALTER TABLE admin_invites ADD COLUMN IF NOT EXISTS full_name text;`,
    `ALTER TABLE admin_invites ADD COLUMN IF NOT EXISTS department text;`,
  ];
}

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
  existing: number;
  backfilled: number;
  auditRowsAttributed: number;
  renumbered: number;
}

export async function runAdminProfileMigration(): Promise<AdminProfileMigrationResult> {
  for (const sql of adminProfileCommands()) {
    await pool.query(sql);
  }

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
  const taken = new Set<string>();
  for (const row of issued.rows as any[]) {
    if (row.staff_id) taken.add(String(row.staff_id));
    const prev = Array.isArray(row.previous_staff_ids) ? row.previous_staff_ids : [];
    for (const p of prev) if (p) taken.add(String(p));
  }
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

    let staffId: string;
    try {
      staffId = generateStaffId(taken);
    } catch (err: any) {
      console.error(
        `[AdminProfiles] could not draw a staff ID for ${row.email ?? row.id}: ${err?.message}`,
      );
      continue;
    }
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

export async function renumberLegacyStaffIds(): Promise<number> {
  const rows = await pool
    .query(`SELECT id, staff_id, previous_staff_ids FROM admin_profiles`)
    .catch((err: any) => {
      console.error(`[AdminProfiles] could not read profiles to renumber: ${err?.message}`);
      return { rows: [] as any[] };
    });

  const legacy = (rows.rows as any[]).filter((r) => isLegacyStaffId(String(r.staff_id)));
  if (!legacy.length) return 0;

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
      console.error(`[AdminProfiles] refusing to write "${next}" — not a current-format staff ID`);
      continue;
    }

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
