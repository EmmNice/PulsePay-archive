import { pool } from "./db.js";

export const FIN_PLANNING_TABLES = [
  "fin_budgets",
  "fin_goals",
  "fin_memory",
  "fin_alerts_sent",
] as const;

export const FIN_UNIQUE_INDEXES = [
  {
    name: "fin_budgets_user_category",
    breaks: "budget upserts (ON CONFLICT has no matching index) and one-budget-per-category",
  },
  {
    name: "fin_memory_user_kind",
    breaks: "memory upserts and one-row-per-kind-per-customer",
  },
  {
    name: "fin_alerts_sent_dedupe",
    breaks: "Fin's alert deduplication — a persisting situation would be re-notified",
  },
] as const;

export const FIN_MIGRATION_MARKER = "Fin planning: ensured by migrate_fin.ts at boot";

export function finPlanningCommands(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS fin_budgets (
       id            SERIAL PRIMARY KEY,
       user_id       VARCHAR NOT NULL,
       category      VARCHAR NOT NULL,
       limit_amount  NUMERIC(14,2) NOT NULL,
       created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS fin_budgets_user_category
       ON fin_budgets (user_id, category)`,

    `CREATE TABLE IF NOT EXISTS fin_goals (
       id             SERIAL PRIMARY KEY,
       user_id        VARCHAR NOT NULL,
       name           TEXT NOT NULL,
       target_amount  NUMERIC(14,2) NOT NULL,
       target_date    DATE,
       vault_id       INTEGER,
       achieved_at    TIMESTAMPTZ,
       created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS fin_goals_user_idx ON fin_goals (user_id, created_at DESC)`,

    `CREATE TABLE IF NOT EXISTS fin_memory (
       id          SERIAL PRIMARY KEY,
       user_id     VARCHAR NOT NULL,
       kind        VARCHAR NOT NULL,
       value       TEXT NOT NULL,
       created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS fin_memory_user_kind
       ON fin_memory (user_id, kind)`,

    `CREATE TABLE IF NOT EXISTS fin_alerts_sent (
       id          SERIAL PRIMARY KEY,
       user_id     VARCHAR NOT NULL,
       rule        VARCHAR NOT NULL,
       dedupe_key  TEXT NOT NULL,
       sent_at     TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS fin_alerts_sent_user_time
       ON fin_alerts_sent (user_id, sent_at DESC)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS fin_alerts_sent_dedupe
       ON fin_alerts_sent (user_id, rule, dedupe_key)`,
  ];
}

export interface FinMigrationResult {
  created: string[];
  present: string[];
  uniqueIndexesVerified: string[];
}

export async function runFinMigration(): Promise<FinMigrationResult> {
  const client = await pool.connect();
  try {
    const before = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1)`,
      [[...FIN_PLANNING_TABLES]],
    );
    const alreadyPresent = new Set(before.rows.map((r) => r.table_name));

    for (const statement of finPlanningCommands()) {
      await client.query(statement);
    }

    const after = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1)`,
      [[...FIN_PLANNING_TABLES]],
    );
    const present = after.rows.map((r) => r.table_name).sort();
    const created = present.filter((t) => !alreadyPresent.has(t));

    const uniqueIndexesVerified: string[] = [];
    for (const idx of FIN_UNIQUE_INDEXES) {
      const found = await client.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = $1`,
        [idx.name],
      );
      const def = found.rows[0]?.indexdef ?? "";
      if (/UNIQUE/i.test(def)) {
        uniqueIndexesVerified.push(idx.name);
      } else {
        console.warn(
          `[Fin migration] ${idx.name} is missing or not UNIQUE — ${idx.breaks}. ` +
            `indexdef: ${def || "(none)"}`,
        );
      }
    }

    for (const table of present) {
      try {
        await client.query(
          `COMMENT ON TABLE ${table} IS '${FIN_MIGRATION_MARKER.replace(/'/g, "''")}'`,
        );
      } catch (err) {
        console.warn(
          `[Fin migration] could not annotate ${table} (cosmetic, ignored):`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (created.length > 0) {
      console.log(`[Fin migration] created ${created.join(", ")}`);
    }
    console.log(
      `[Fin migration] ${present.length}/${FIN_PLANNING_TABLES.length} planning tables in ` +
        `place (${present.join(", ")}); ${uniqueIndexesVerified.length}/` +
        `${FIN_UNIQUE_INDEXES.length} unique indexes verified.`,
    );

    return { created, present, uniqueIndexesVerified };
  } finally {
    client.release();
  }
}
