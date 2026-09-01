/**
 * Create Fin's four planning tables at boot.
 *
 * ## WHY THIS EXISTS
 *
 * `fin/schema.ts` creates these tables with `CREATE TABLE IF NOT EXISTS` from a memoised
 * promise, on the first request that needs them — 13 call sites across `budgets.ts`,
 * `goals.ts`, `memory.ts` and `watch.ts` each `await ensureFinPlanningSchema()` before
 * touching the database. That works, and it is why Fin functions in production today.
 *
 * What it does not do is fail where anybody can see it.
 *
 * The tables are absent from `verify-migrations.mjs`, so nothing on the deploy path asserts
 * they exist. They are absent from the Drizzle schema in `lib/db` too — deliberately, see
 * the docblock in `fin/schema.ts` — so `drizzle-kit push` does not know about them either.
 * The result is a feature whose schema is created by the first customer to open the Fin tab
 * on a fresh database. If that DDL fails there — a permissions change, a name collision, a
 * connection limit reached at exactly the wrong moment — the failure surfaces as a broken
 * Fin screen for a customer, not as a red deploy for us, and `runFinWatch`'s hourly sweep
 * starts throwing on a schedule with nobody watching.
 *
 * So the tables are now created at boot as well, and asserted afterwards. The lazy path
 * stays exactly as it is: it is the reason a database that predates this file already has
 * the tables, and its `IF NOT EXISTS` statements become no-ops once this has run. Removing
 * it would trade a redundant safety net for a hard dependency on boot ordering.
 *
 * ## Why this is NOT fatal at boot
 *
 * Unlike `idempotency_keys` — where a missing table stops the entire payment surface and
 * `runIdempotencyMigration` rightly aborts the boot — a missing Fin table costs the Fin tab
 * and nothing else. Payments, transfers, cards and KYC do not read these tables. And the
 * lazy path is still there to try again on first use. Killing a deploy that serves every
 * other feature correctly because Fin's budgets table could not be created is the wrong
 * trade, so this logs loudly and lets boot continue.
 *
 * ## Why a COMMENT, and why it matters
 *
 * `runFinWatch()` is scheduled during boot and calls `ensureFinPlanningSchema()`, so by the
 * time any verification runs the tables may exist because the LAZY path created them — which
 * would make an existence check pass while this migration was silently broken. The comment
 * below is set only here, so `verify-migrations.mjs` can distinguish "the migration ran"
 * from "something created these tables". `COMMENT ON` is cosmetic to Postgres and is
 * therefore applied best-effort: a failure to annotate must not fail the migration.
 *
 * Every statement is idempotent: safe on a fresh database, a partially-migrated one, or one
 * that has already been migrated.
 *
 * ORDERING: independent of every other migration. These tables have no foreign keys (see
 * `fin/schema.ts` on why `fin_goals.vault_id` deliberately has none), so this can run at any
 * point in the boot sequence without a pre-flight probe for another table.
 */
import { pool } from "./db.js";

/** The tables this migration is responsible for, in creation order. */
export const FIN_PLANNING_TABLES = [
  "fin_budgets",
  "fin_goals",
  "fin_memory",
  "fin_alerts_sent",
] as const;

/**
 * Indexes whose UNIQUE-ness is load-bearing, and what breaks without each.
 *
 * These are not merely performance indexes. `budgets.ts` and `memory.ts` upsert with
 * `ON CONFLICT (user_id, category)` / `(user_id, kind)`, which is a syntax error without a
 * matching unique index — and `watch.ts` CLAIMS an alert by inserting into
 * `fin_alerts_sent`, so without its unique index two overlapping sweeps both see no
 * previous send and the customer is notified twice about the same situation.
 */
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

/**
 * The marker that proves THIS file created the tables rather than the lazy path.
 * Read by `verify-migrations.mjs`. Changing the text means changing it there too.
 */
export const FIN_MIGRATION_MARKER = "Fin planning: ensured by migrate_fin.ts at boot";

/**
 * The DDL, verbatim from `fin/schema.ts`.
 *
 * Exported as data so a test can assert this list against that module's statements — two
 * copies of a CREATE TABLE is exactly the kind of duplication that drifts, and the drift
 * would be invisible until a fresh database produced subtly different columns depending on
 * which path won the race.
 *
 * Three details are deliberate and must not be "tidied" to match the other migrations:
 *
 *   - `TIMESTAMPTZ`, not `timestamp`. Every sibling migration uses bare `timestamp`; Fin
 *     uses `TIMESTAMPTZ`, and any database that already ran the lazy path has it that way.
 *   - `NUMERIC(14,2)` on both amount columns, wider than `vault_savings`'s `numeric(10,2)`.
 *     That headroom is intentional on the planning side.
 *   - No foreign keys anywhere, including `fin_goals.vault_id`.
 */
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
  /** Tables this run actually created — empty on an already-migrated database. */
  created: string[];
  /** Every table now present. Should equal FIN_PLANNING_TABLES. */
  present: string[];
  /** Load-bearing unique indexes confirmed UNIQUE in pg_indexes. */
  uniqueIndexesVerified: string[];
}

export async function runFinMigration(): Promise<FinMigrationResult> {
  const client = await pool.connect();
  try {
    // Measured BEFORE the DDL, so the boot log can say what this run changed rather than
    // reporting "created" on every restart for the life of the service.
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

    /*
     * Verify rather than trust, for the same reason `migrate_idempotency.ts` does: a
     * non-unique index here does not fail loudly. It degrades an upsert into a duplicate
     * row and Fin's alert dedupe into no dedupe, both only under concurrency, which is the
     * condition least likely to be reproduced before a customer is notified four times in
     * an hour about the same overspend.
     *
     * Reported, not thrown. The `ON CONFLICT` statements in `budgets.ts` and `memory.ts`
     * will fail on their own and visibly if the index is genuinely wrong, and refusing to
     * finish this migration would also skip the annotation below without fixing anything.
     */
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

    /*
     * Best-effort annotation. This is what lets `verify-migrations.mjs` tell "migrate_fin
     * ran" apart from "the lazy path in fin/schema.ts got there first", which matters
     * because runFinWatch() calls that path during this very boot.
     *
     * Interpolated rather than parameterised because `COMMENT ON ... IS $1` is a syntax
     * error in Postgres — the same reason migrate_swerv.ts interpolates its comments. The
     * value is a module constant, never input.
     */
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
