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

      /*
       * Actions Fin has offered, and what became of them.
       *
       * A row is a server-side offer. The client confirms it by id and the executor alone decides what the
       * id means, so an action Fin never proposed cannot run, and the result is written back here for Fin
       * to state. `status` is the idempotency guard: execution claims the row with
       * `UPDATE ... WHERE status = 'pending'`, so of two taps exactly one wins.
       * The payload never contains a credential. The PIN is consumed by the PIN gate on the confirm request.
       */
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS fin_pending_actions (
          id              VARCHAR PRIMARY KEY,
          user_id         VARCHAR NOT NULL,
          conversation_id INTEGER,
          kind            VARCHAR NOT NULL,
          label           TEXT NOT NULL,
          summary         TEXT NOT NULL,
          payload         JSONB NOT NULL,
          requires_pin    BOOLEAN NOT NULL DEFAULT false,
          status          VARCHAR NOT NULL DEFAULT 'pending',
          result          JSONB,
          failure_reason  TEXT,
          created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
          expires_at      TIMESTAMPTZ NOT NULL,
          executed_at     TIMESTAMPTZ
        )
      `);
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS fin_pending_actions_user_idx
          ON fin_pending_actions (user_id, created_at DESC)
      `);
      /** The lookup the confirm route makes: this id, owned by this user, still pending. */
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS fin_pending_actions_open_idx
          ON fin_pending_actions (user_id, status, expires_at)
      `);

      /*
       * Debts the customer has told Fin about: loans from other banks, loan apps, family, cooperatives.
       * PulsePay holds no loan records, so without this Fin cannot plan repayments. Customer-reported
       * and labelled that way wherever it is shown.
       */
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS fin_debts (
          id                SERIAL PRIMARY KEY,
          user_id           VARCHAR NOT NULL,
          name              TEXT NOT NULL,
          balance           NUMERIC(14,2) NOT NULL,
          monthly_rate_pct  NUMERIC(7,3) NOT NULL DEFAULT 0,
          minimum_payment   NUMERIC(14,2) NOT NULL DEFAULT 0,
          created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS fin_debts_user_name ON fin_debts (user_id, lower(name))
      `);
    })().catch((err) => {
      ready = null;
      throw err;
    });
  }
  return ready;
}
