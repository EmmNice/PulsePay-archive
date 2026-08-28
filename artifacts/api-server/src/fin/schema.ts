/**
 * The tables behind Fin's planning features, created on first use.
 *
 * ## Why runtime DDL rather than a migration
 *
 * Deploys do not run `drizzle-kit push`. `ai/finConversation.ts` already establishes the
 * pattern for this — a memoised promise issuing `CREATE TABLE IF NOT EXISTS` — and these
 * tables follow it exactly rather than inventing a second convention.
 *
 * ## Why these are not in the Drizzle schema
 *
 * Same reason as `fin_conversations`: the Drizzle schema in `lib/db` is pushed by hand, so
 * a table declared there but never pushed is a table that does not exist in production
 * while appearing to exist in the code. Ensuring it here means the first request that needs
 * it creates it.
 *
 * ## One ensure function, not three
 *
 * Budgets, goals and memory arrive together and are read together on every Fin turn. Three
 * separate memoised promises would mean three round trips on a cold start and three places
 * for the same `IF NOT EXISTS` mistake.
 */

import { sql } from "drizzle-orm";
import { db } from "../db.js";

let ready: Promise<void> | null = null;

export async function ensureFinPlanningSchema(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      /*
       * ── Budgets ───────────────────────────────────────────────────────────────
       *
       * `category` holds a `CategoryKey` from `categorise.ts`, deliberately: a budget has
       * to be measured against the same grouping the spending breakdown uses, or the
       * customer sees "Airtime ₦9,000" in one place and a budget of ₦8,000 "not exceeded"
       * in another. It is a VARCHAR rather than an enum because the category set is
       * defined in TypeScript and a database enum would be a second source of truth that
       * needs a migration to extend.
       *
       * One budget per category per customer, enforced by the database. "Set my food
       * budget to ₦80,000" said twice is an edit, not a second budget, and application
       * checks lose that race between two tabs.
       *
       * Monthly only, and monthly is not a column. Weekly and annual budgets are a real
       * thing customers want, and adding a period column now would mean every progress
       * calculation, every alert threshold and every prompt line has to handle three
       * periods before any of them has been used once. A period column can be added when
       * there is a second period to put in it.
       */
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

      /*
       * ── Goals ─────────────────────────────────────────────────────────────────
       *
       * `vault_id` is the important column and it is NULLABLE on purpose.
       *
       * When a goal is linked to a Vault, progress is read from `vault_savings.saved_amount`
       * — the authoritative record of money that has actually moved. This table never
       * stores a saved amount of its own, because two records of the same money will
       * eventually disagree and the wrong one will be the one shown to the customer.
       *
       * When it is not linked, the goal is a PLAN and nothing more: a target and a date,
       * with no money set aside against it. Those goals are still worth having — "I want
       * ₦1,000,000 by June" is a useful thing for Fin to know and plan around — but every
       * layer above this one has to say so rather than implying progress that does not
       * exist. `goals.ts` returns `saved: null` for them and the prompt states it.
       *
       * No foreign key to vault_savings. A customer who breaks a vault should not have the
       * goal deleted from under them by a cascade, and should not be blocked from breaking
       * it by a restrict; the goal simply becomes unlinked, which `goals.ts` detects by the
       * vault row being absent.
       */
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

      /*
       * ── Memory ────────────────────────────────────────────────────────────────
       *
       * What Fin is allowed to remember, and nothing else.
       *
       * The brief asked for personalisation: if a customer says they are trying to save
       * ₦2,000,000 this year, Fin should use that later. The obvious implementation is to
       * store what the customer said and replay it, and that is the wrong shape — it turns
       * into an unbounded pile of free text that grows every conversation, gets sent to a
       * third-party model on every turn, and cannot be audited or explained to the customer.
       *
       * So `kind` is an ALLOWLIST enforced in `memory.ts`, and there is exactly one row per
       * kind per customer. A savings target is not stored here at all: that is a goal, and
       * goals have a table with a target and a date. What is left is the small set of facts
       * the ledger genuinely cannot supply — see MEMORY_KINDS.
       */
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

      /*
       * ── Alerts already sent ───────────────────────────────────────────────────
       *
       * This table exists to make Fin STOP talking, not to make it talk.
       *
       * `notifyUser` deduplicates on `push_outbox.dedupe_key`, which prevents the same EVENT
       * being enqueued twice. It has no concept of how many things a customer has been told
       * this week, and there is no rate limit, quiet-hours window or daily cap anywhere in the
       * notification system. So a set of alert rules wired directly into it would fire once per
       * rule per sweep, and a customer having a bad month — over on two budgets, a payment due,
       * spending up in a category — would be notified four times in an hour.
       *
       * `sent_at` is what the weekly cap and the minimum gap are computed from, and `rule` plus
       * `dedupe_key` is what stops one situation being reported repeatedly as it persists: a
       * budget stays over for the rest of the month, and the customer needs to hear that once.
       *
       * Rows are kept rather than pruned aggressively. The cap only needs a week, but "what has
       * Fin been telling this customer" is the first question anybody will ask when a complaint
       * about notifications arrives, and it cannot be answered from a table that deleted itself.
       */
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS fin_alerts_sent (
          id          SERIAL PRIMARY KEY,
          user_id     VARCHAR NOT NULL,
          rule        VARCHAR NOT NULL,
          dedupe_key  TEXT NOT NULL,
          sent_at     TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      // The cap query: everything this customer has been sent since a cutoff.
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS fin_alerts_sent_user_time
          ON fin_alerts_sent (user_id, sent_at DESC)
      `);
      /*
       * One row per situation, enforced by the database.
       *
       * Two sweeps overlapping — a slow one and the next tick — would otherwise both see no
       * previous send and both notify. The insert is the claim, so the loser of the race
       * inserts nothing and sends nothing.
       */
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS fin_alerts_sent_dedupe
          ON fin_alerts_sent (user_id, rule, dedupe_key)
      `);
    })().catch((err) => {
      // Same recovery as ensureFinSchema: a failed attempt must not memoise, or the
      // process never retries and every subsequent request fails for the same reason.
      ready = null;
      throw err;
    });
  }
  return ready;
}
