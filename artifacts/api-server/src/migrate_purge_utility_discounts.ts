import { pool } from "./db.js";

const DISCOUNT_RULES_KEY = "biller_instant_discounts";

const INERT_KINDS = ["cable", "electricity"] as const;

export async function runPurgeUtilityDiscountsMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'bank_controls'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] bank_controls absent — skipping utility discount purge");
    return;
  }

  const existing = await pool.query(`SELECT value FROM bank_controls WHERE key = $1`, [
    DISCOUNT_RULES_KEY,
  ]);
  const raw = existing.rows[0]?.value;
  if (!raw) {
    return;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(String(raw)) as Record<string, unknown>;
  } catch {
    console.error(
      `[Migration] ${DISCOUNT_RULES_KEY} is not valid JSON — left untouched. ` +
        `Discounts are already inactive while it stays this way; fix it in the admin editor.`,
    );
    return;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

  const present = INERT_KINDS.filter((kind) => {
    const table = parsed[kind];
    return !!table && typeof table === "object" && Object.keys(table as object).length > 0;
  });
  if (present.length === 0) return;

  for (const kind of present) {
    console.log(
      `[Migration] purging inert ${kind} discounts: ${JSON.stringify(parsed[kind])} ` +
        `(never applied at checkout — the utility fee is utility_convenience_fee)`,
    );
  }

  for (const kind of INERT_KINDS) delete parsed[kind];

  await pool.query(
    `UPDATE bank_controls SET value = $1, updated_at = NOW() WHERE key = $2`,
    [JSON.stringify(parsed), DISCOUNT_RULES_KEY],
  );

  console.log(
    `[Migration] biller_instant_discounts cleaned — ${present.join(" and ")} removed, ` +
      `airtime and data left untouched`,
  );
}
