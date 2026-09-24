import { sql } from "drizzle-orm";
import { db } from "../db.js";

let ready: Promise<void> | null = null;

export async function ensureFinPlanningSchema(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS fin_budgets (
          id            SERIAL PRIMARY KEY,
          user_id       VARCHAR NOT NULL,
          category      VARCHAR NOT NULL,
          limit_amount  NUMERIC(14,2) NOT NULL,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS fin_budgets_user_category
          ON fin_budgets (user_id, category)
      `);

      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS fin_goals (
          id             SERIAL PRIMARY KEY,
          user_id        VARCHAR NOT NULL,
          name           TEXT NOT NULL,
          target_amount  NUMERIC(14,2) NOT NULL,
          target_date    DATE,
          vault_id       INTEGER,
          achieved_at    TIMESTAMPTZ,
          created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS fin_goals_user_idx ON fin_goals (user_id, created_at DESC)
      `);

      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS fin_memory (
          id          SERIAL PRIMARY KEY,
          user_id     VARCHAR NOT NULL,
          kind        VARCHAR NOT NULL,
          value       TEXT NOT NULL,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS fin_memory_user_kind
          ON fin_memory (user_id, kind)
      `);

      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS fin_alerts_sent (
          id          SERIAL PRIMARY KEY,
          user_id     VARCHAR NOT NULL,
          rule        VARCHAR NOT NULL,
          dedupe_key  TEXT NOT NULL,
          sent_at     TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS fin_alerts_sent_user_time
          ON fin_alerts_sent (user_id, sent_at DESC)
      `);
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS fin_alerts_sent_dedupe
          ON fin_alerts_sent (user_id, rule, dedupe_key)
      `);
    })().catch((err) => {
      ready = null;
      throw err;
    });
  }
  return ready;
}
