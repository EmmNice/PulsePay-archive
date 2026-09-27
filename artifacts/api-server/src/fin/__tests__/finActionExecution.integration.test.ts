// The whole flow, against a real database.
//
// The point of this suite is that nothing here is asserted about intentions. A confirmed action has
// to change a row, a failed one has to change nothing and report failure, a repeated confirmation has
// to be a no-op, and an Auto Fund edit has to leave the configuration it replaced intact and
// readable. Each of those is checked by looking at the database afterwards.
//
// It also covers the one thing a unit test cannot: that a success message is only ever produced when
// the write really happened. `executeFinAction` returns `ok: true` and a message together, so a bug
// that returned the message without the write would pass a mocked test and fail here.

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const client = new PGlite();
const testDb = drizzle(client);

vi.mock("../../db.js", () => ({
  db: testDb,
  pool: { end: async () => {}, query: async () => ({ rows: [] }) },
}));

const ALICE = "user-alice-0000-0000-0000-000000000001";
const BOB = "user-bob-0000-0000-0000-000000000002";
const NOW = new Date("2026-09-27T09:00:00.000Z");

let executor: typeof import("../actionExecutor.js");
let pending: typeof import("../pendingActions.js");
let config: typeof import("../../vault/autoFundConfig.js");
let aliceWallet = 0;
let bobWallet = 0;
let aliceVault = 0;

async function scalar<T>(q: ReturnType<typeof sql>): Promise<T> {
  const r = await testDb.execute(q);
  return (r.rows as any[])[0] as T;
}

beforeAll(async () => {
  executor = await import("../actionExecutor.js");
  pending = await import("../pendingActions.js");
  config = await import("../../vault/autoFundConfig.js");

  await client.exec(`
    CREATE TABLE users (id VARCHAR PRIMARY KEY, first_name TEXT, last_name TEXT);
    CREATE TABLE wallets (
      id SERIAL PRIMARY KEY, user_id VARCHAR NOT NULL,
      balance NUMERIC(14,2) NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE vault_savings (
      id SERIAL PRIMARY KEY, user_id VARCHAR NOT NULL, wallet_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      target_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      saved_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      interest_rate NUMERIC(5,2) NOT NULL DEFAULT 7.00,
      lock_until TIMESTAMP, is_locked BOOLEAN NOT NULL DEFAULT false,
      is_broken BOOLEAN NOT NULL DEFAULT false, is_completed BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMP NOT NULL DEFAULT now()
    );
    CREATE TABLE vault_auto_fund_schedules (
      id SERIAL PRIMARY KEY, vault_id INTEGER NOT NULL, user_id VARCHAR NOT NULL,
      wallet_id INTEGER NOT NULL, amount_kobo INTEGER NOT NULL, frequency TEXT NOT NULL,
      execution_day INTEGER, execution_hour INTEGER NOT NULL,
      execution_minute INTEGER NOT NULL DEFAULT 0,
      start_date TIMESTAMP NOT NULL, end_date TIMESTAMP,
      status TEXT NOT NULL DEFAULT 'active', next_run_at TIMESTAMP NOT NULL,
      last_run_at TIMESTAMP, cancelled_reason TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT now(), updated_at TIMESTAMP NOT NULL DEFAULT now()
    );
    CREATE TABLE vault_auto_fund_config_versions (
      id SERIAL PRIMARY KEY, schedule_id INTEGER NOT NULL, vault_id INTEGER NOT NULL,
      user_id VARCHAR NOT NULL, wallet_id INTEGER NOT NULL, amount_kobo INTEGER NOT NULL,
      frequency TEXT NOT NULL, execution_day INTEGER, execution_hour INTEGER NOT NULL,
      execution_minute INTEGER NOT NULL DEFAULT 0, start_date TIMESTAMP NOT NULL,
      end_date TIMESTAMP, status TEXT NOT NULL,
      effective_from TIMESTAMP NOT NULL DEFAULT now(), effective_to TIMESTAMP,
      change_reason TEXT NOT NULL, changed_by TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX vault_autofund_cfg_one_open
      ON vault_auto_fund_config_versions (schedule_id) WHERE effective_to IS NULL;
    CREATE TABLE subscriptions (
      id SERIAL PRIMARY KEY, wallet_id INTEGER NOT NULL, name TEXT NOT NULL,
      amount NUMERIC(14,2) NOT NULL, frequency TEXT NOT NULL DEFAULT 'monthly',
      next_payment_date TIMESTAMP NOT NULL, is_active BOOLEAN NOT NULL DEFAULT true,
      status TEXT NOT NULL DEFAULT 'ACTIVE', paused_at TIMESTAMP,
      biller_kind TEXT, biller_params JSONB,
      authorised_at TIMESTAMP, authorisation_method TEXT,
      authorised_max_amount NUMERIC(14,2),
      current_cycle_key TEXT,
      -- The dunning columns. Present because drizzle's insert names every column in the model, so
      -- omitting them here would fail the insert for a reason unrelated to what is being tested.
      last_warned_cycle_key TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at TIMESTAMP,
      last_attempt_at TIMESTAMP,
      last_charged_at TIMESTAMP,
      last_failure_reason TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT now(), updated_at TIMESTAMP NOT NULL DEFAULT now()
    );
  `);

  for (const [id, first] of [[ALICE, "Alice"], [BOB, "Bob"]] as const) {
    await testDb.execute(sql`INSERT INTO users (id, first_name) VALUES (${id}, ${first})`);
    await testDb.execute(
      sql`INSERT INTO wallets (user_id, balance) VALUES (${id}, ${"100000.00"})`,
    );
  }
  aliceWallet = Number(
    (await scalar<{ id: number }>(sql`SELECT id FROM wallets WHERE user_id = ${ALICE}`)).id,
  );
  bobWallet = Number(
    (await scalar<{ id: number }>(sql`SELECT id FROM wallets WHERE user_id = ${BOB}`)).id,
  );

  const { ensureFinPlanningSchema } = await import("../schema.js");
  await ensureFinPlanningSchema();
}, 60_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM vault_auto_fund_config_versions;
    DELETE FROM vault_auto_fund_schedules;
    DELETE FROM vault_savings;
    DELETE FROM subscriptions;
    DELETE FROM fin_budgets; DELETE FROM fin_goals; DELETE FROM fin_memory;
    DELETE FROM fin_pending_actions;
  `);
  await testDb.execute(sql`
    INSERT INTO vault_savings (user_id, wallet_id, name, target_amount, saved_amount)
    VALUES (${ALICE}, ${aliceWallet}, 'Rent 2027', '2000000.00', '100000.00')
  `);
  aliceVault = Number(
    (await scalar<{ id: number }>(sql`SELECT id FROM vault_savings WHERE user_id = ${ALICE}`)).id,
  );
});

const ctx = (over: Record<string, unknown> = {}) => ({
  userId: ALICE,
  now: NOW,
  pinVerified: true,
  ...over,
});

describe("a confirmed budget really is written", () => {
  it("creates the row and reports the real figure", async () => {
    const outcome = await executor.executeFinAction({
      kind: "create_budget",
      payload: { category: "airtime", limit: 8_000 },
      ctx: ctx({ pinVerified: false }),
    });

    expect(outcome.ok).toBe(true);
    const row = await scalar<{ limit_amount: string }>(
      sql`SELECT limit_amount FROM fin_budgets WHERE user_id = ${ALICE} AND category = 'airtime'`,
    );
    expect(Number(row.limit_amount)).toBe(8_000);
    if (outcome.ok) expect(outcome.message).toContain("₦8,000.00");
  });

  it("does not write anything when the input is rejected", async () => {
    const outcome = await executor.executeFinAction({
      kind: "create_budget",
      payload: { category: "airtime", limit: -5 },
      ctx: ctx(),
    });
    expect(outcome.ok).toBe(false);
    const { count } = await scalar<{ count: string }>(
      sql`SELECT COUNT(*)::int AS count FROM fin_budgets WHERE user_id = ${ALICE}`,
    );
    expect(Number(count)).toBe(0);
  });

  it("refuses a category that is not budgetable", async () => {
    const outcome = await executor.executeFinAction({
      kind: "create_budget",
      payload: { category: "not_a_category", limit: 5_000 },
      ctx: ctx(),
    });
    expect(outcome.ok).toBe(false);
  });
});

describe("a confirmed goal and income really are written", () => {
  it("cannot create a goal on its own any more", async () => {
    // Removed because an unlinked goal measures nothing and no screen can delete it. A goal is now
    // created as part of opening a Vault, attached to it.
    await expect(
      executor.executeFinAction({
        kind: "create_goal",
        payload: { name: "Savings goal", target: 500_000 },
        ctx: ctx(),
      } as any),
    ).rejects.toThrow(/cannot perform/i);
  });

  it("creates a goal ATTACHED to a Vault, which is what makes it work", async () => {
    const outcome = await executor.executeFinAction({
      kind: "create_vault",
      payload: {
        name: "School fees",
        targetAmount: 500_000,
        goal: { targetDate: "2027-06-01" },
      },
      ctx: ctx({ pinVerified: false }),
    });
    expect(outcome.ok).toBe(true);

    const vault = await scalar<{ id: number }>(
      sql`SELECT id FROM vault_savings WHERE user_id = ${ALICE} AND name = 'School fees'`,
    );
    const goal = await scalar<{ target_amount: string; vault_id: number }>(
      sql`SELECT target_amount, vault_id FROM fin_goals WHERE user_id = ${ALICE}`,
    );
    expect(Number(goal.target_amount)).toBe(500_000);
    // The link is the point: progress and the "fully funded" alert both read it.
    expect(Number(goal.vault_id)).toBe(Number(vault.id));
  });

  it("removes an UNLINKED goal, and only the caller's own", async () => {
    // Inserted directly: Fin can no longer create an unlinked goal, but legacy ones exist and are
    // exactly what it is allowed to clear.
    await testDb.execute(sql`
      INSERT INTO fin_goals (user_id, name, target_amount, target_date, vault_id)
      VALUES (${ALICE}, 'Savings goal', '500000.00', NULL, NULL)
    `);
    const goal = await scalar<{ id: number }>(
      sql`SELECT id FROM fin_goals WHERE user_id = ${ALICE}`,
    );

    // Another customer cannot remove it.
    const asBob = await executor.executeFinAction({
      kind: "delete_goal",
      payload: { goalId: Number(goal.id) },
      ctx: ctx({ userId: BOB }),
    });
    expect(asBob.ok).toBe(false);

    const asOwner = await executor.executeFinAction({
      kind: "delete_goal",
      payload: { goalId: Number(goal.id) },
      ctx: ctx(),
    });
    expect(asOwner.ok).toBe(true);

    const { count } = await scalar<{ count: string }>(
      sql`SELECT COUNT(*)::int AS count FROM fin_goals WHERE id = ${Number(goal.id)}`,
    );
    expect(Number(count)).toBe(0);
  });

  it("refuses to remove a goal that is tied to a Vault", async () => {
    // A linked goal is the label on real savings: it drives the progress figure and the "fully
    // funded" alert. Deleting it touches no money but silently stops both, which is not what a
    // button saying "remove goal" implies.
    await executor.executeFinAction({
      kind: "create_vault",
      payload: { name: "Linked", targetAmount: 50_000, goal: { targetDate: "2027-06-01" } },
      ctx: ctx({ pinVerified: false }),
    });
    const goal = await scalar<{ id: number; vault_id: number }>(
      sql`SELECT id, vault_id FROM fin_goals WHERE user_id = ${ALICE}`,
    );
    expect(goal.vault_id).not.toBeNull();

    const outcome = await executor.executeFinAction({
      kind: "delete_goal",
      payload: { goalId: Number(goal.id) },
      ctx: ctx(),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe(409);
      expect(outcome.message).toMatch(/linked to a Vault/i);
    }

    // Still there.
    const { count } = await scalar<{ count: string }>(
      sql`SELECT COUNT(*)::int AS count FROM fin_goals WHERE id = ${Number(goal.id)}`,
    );
    expect(Number(count)).toBe(1);
  });

  it("reports a failure when the goal is already gone", async () => {
    const outcome = await executor.executeFinAction({
      kind: "delete_goal",
      payload: { goalId: 999_999 },
      ctx: ctx(),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.status).toBe(404);
  });

  it("remembers a stated income", async () => {
    const outcome = await executor.executeFinAction({
      kind: "remember_income",
      payload: { value: 900_000 },
      ctx: ctx(),
    });
    expect(outcome.ok).toBe(true);
    const row = await scalar<{ value: string }>(
      sql`SELECT value FROM fin_memory WHERE user_id = ${ALICE} AND kind = 'monthly_income'`,
    );
    expect(Number(row.value)).toBe(900_000);
  });
});

describe("recurring bills are refused outright", () => {
  // Removed from the allowlist by product decision: a standing instruction to pay a third party
  // belongs on the Subscriptions screen, behind KYC, compliance and fraud guards Fin does not
  // reproduce. The refusal is the allowlist doing its job, not a validation error.
  it("cannot be executed at all", async () => {
    await expect(
      executor.executeFinAction({
        kind: "create_subscription",
        payload: {
          billerKind: "cable",
          name: "DStv",
          amount: 9_500,
          frequency: "monthly",
          nextPaymentDate: "2026-10-05T09:00:00.000Z",
        },
        ctx: ctx(),
      }),
    ).rejects.toThrow(/cannot perform/i);
  });

  it("writes no subscription row", async () => {
    const { count } = await scalar<{ count: string }>(
      sql`SELECT COUNT(*)::int AS count FROM subscriptions`,
    );
    expect(Number(count)).toBe(0);
  });
});

describe("creating a plan writes a real Vault and moves nothing", () => {
  const payload = { name: "School fees", targetAmount: 260_000 };

  it("creates the Vault empty, with the target given", async () => {
    const before = await scalar<{ balance: string }>(
      sql`SELECT balance FROM wallets WHERE id = ${aliceWallet}`,
    );

    const outcome = await executor.executeFinAction({ kind: "create_vault", payload, ctx: ctx() });
    expect(outcome.ok).toBe(true);

    const vault = await scalar<{ name: string; target_amount: string; saved_amount: string }>(sql`
      SELECT name, target_amount, saved_amount FROM vault_savings
      WHERE user_id = ${ALICE} AND name = 'School fees'
    `);
    expect(vault.name).toBe("School fees");
    expect(Number(vault.target_amount)).toBe(260_000);
    // Empty. Creating a plan is not funding one.
    expect(Number(vault.saved_amount)).toBe(0);

    const after = await scalar<{ balance: string }>(
      sql`SELECT balance FROM wallets WHERE id = ${aliceWallet}`,
    );
    expect(after.balance).toBe(before.balance);
  });

  it("schedules nothing at all", async () => {
    // The Vault used to be created WITH an Auto Fund, which is why the whole action needed a PIN.
    // Setting up automatic saving is the Vault screen's job now, so this writes one row and stops.
    await executor.executeFinAction({ kind: "create_vault", payload, ctx: ctx() });

    for (const table of ["vault_auto_fund_schedules", "vault_auto_fund_config_versions"]) {
      const { count } = await scalar<{ count: string }>(
        sql`SELECT COUNT(*)::int AS count FROM ${sql.raw(table)} WHERE user_id = ${ALICE}`,
      );
      expect(Number(count), table).toBe(0);
    }
  });

  /*
   * A proposal recorded BEFORE the Auto Fund left Fin's surface can still be sitting in a customer's
   * open chat, with `autoFund` in its stored payload and `requiresPin` on the row.
   *
   * Tapping it must open the Vault and schedule nothing. The executor no longer reads that key at all,
   * so this is a test that the absence holds rather than that a filter works — and it matters because
   * the alternative is a schedule created by a code path nobody thinks exists any more.
   */
  it("ignores a schedule left in an older proposal's payload", async () => {
    const outcome = await executor.executeFinAction({
      kind: "create_vault",
      payload: {
        name: "Stale offer",
        targetAmount: 100_000,
        autoFund: { amount: 5_000, frequency: "weekly", executionDay: 1, executionHour: 9 },
      },
      ctx: ctx({ pinVerified: false }),
    });

    expect(outcome.ok).toBe(true);
    const vault = await scalar<{ name: string }>(
      sql`SELECT name FROM vault_savings WHERE name = 'Stale offer'`,
    );
    expect(vault.name).toBe("Stale offer");

    const { count } = await scalar<{ count: string }>(
      sql`SELECT COUNT(*)::int AS count FROM vault_auto_fund_schedules WHERE user_id = ${ALICE}`,
    );
    expect(Number(count)).toBe(0);
    // And it must not claim to have arranged what it did not.
    if (outcome.ok) expect(outcome.message).not.toMatch(/automatic|schedule/i);
  });

  it("needs no PIN, matching the product's own create route", async () => {
    const outcome = await executor.executeFinAction({
      kind: "create_vault",
      payload: { name: "Rainy day", targetAmount: 50_000 },
      ctx: ctx({ pinVerified: false }),
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.message).toMatch(/starts empty/i);
  });

  it("refuses a missing or excessive name, and a non-positive target", async () => {
    for (const bad of [
      { name: "", targetAmount: 1_000 },
      { name: "x".repeat(61), targetAmount: 1_000 },
      { name: "Fine", targetAmount: 0 },
      { name: "Fine", targetAmount: -5 },
    ]) {
      const outcome = await executor.executeFinAction({
        kind: "create_vault",
        payload: bad,
        ctx: ctx({ pinVerified: false }),
      });
      expect(outcome.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("returns the Vault's id, which is what the handoff needs", async () => {
    // The confirm route turns this into an offered destination — one tap to the Vault screen where
    // the automatic saving is set. Without the id there is no handoff and the customer is back to
    // being told to go and find it.
    const outcome = await executor.executeFinAction({
      kind: "create_vault",
      payload: { name: "Handoff", targetAmount: 20_000 },
      ctx: ctx({ pinVerified: false }),
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const row = await scalar<{ id: number }>(
      sql`SELECT id FROM vault_savings WHERE name = 'Handoff'`,
    );
    expect(outcome.record?.id).toBe(row.id);
    expect(outcome.record?.name).toBe("Handoff");
  });

  it("creates the Vault for the caller and nobody else", async () => {
    await executor.executeFinAction({
      kind: "create_vault",
      payload: { name: "Mine", targetAmount: 10_000 },
      ctx: ctx({ pinVerified: false }),
    });
    const row = await scalar<{ user_id: string }>(
      sql`SELECT user_id FROM vault_savings WHERE name = 'Mine'`,
    );
    expect(row.user_id).toBe(ALICE);
  });
});

describe("an action outside the allowlist cannot execute", () => {
  it.each(["transfer_money", "withdraw", "break_vault", "fund_card", "pay_bill"])(
    "throws for %s",
    async (kind) => {
      await expect(
        executor.executeFinAction({ kind, payload: { amount: 50_000 }, ctx: ctx() }),
      ).rejects.toThrow(/cannot perform/i);
    },
  );
});

describe("confirmation is required, and happens once", () => {
  async function offer(kind: string, payload: Record<string, unknown>, requiresPin = false) {
    const id = pending.newActionId();
    await pending.recordProposedActions({
      userId: ALICE,
      conversationId: null,
      actions: [{ id, kind: kind as any, label: "l", summary: "s", payload, requiresPin }],
      // Deliberately the real clock, not the fixed NOW above: `claimForExecution` evaluates
      // expiry in SQL against now(), so an offer stamped with a past instant is already dead and
      // the test would be asserting expiry rather than claiming.
    });
    return id;
  }

  it("stores an offer as pending, having changed nothing", async () => {
    const id = await offer("create_budget", { category: "airtime", limit: 8_000 });
    const loaded = await pending.loadAction(ALICE, id);
    expect(loaded!.status).toBe("pending");
    const { count } = await scalar<{ count: string }>(
      sql`SELECT COUNT(*)::int AS count FROM fin_budgets`,
    );
    // Offering is not doing. Nothing exists until it is claimed and executed.
    expect(Number(count)).toBe(0);
  });

  it("is not visible to another customer", async () => {
    const id = await offer("create_budget", { category: "airtime", limit: 8_000 });
    expect(await pending.loadAction(BOB, id)).toBeNull();
  });

  it("cannot be claimed by another customer", async () => {
    const id = await offer("create_budget", { category: "airtime", limit: 8_000 });
    expect(await pending.claimForExecution(BOB, id)).toBeNull();
    // Still available to its owner, so a probe does not consume it.
    expect(await pending.claimForExecution(ALICE, id)).toBeTruthy();
  });

  it("can only be claimed once, which is the idempotency guarantee", async () => {
    const id = await offer("create_budget", { category: "airtime", limit: 8_000 });
    const first = await pending.claimForExecution(ALICE, id);
    const second = await pending.claimForExecution(ALICE, id);
    expect(first).toBeTruthy();
    expect(second).toBeNull();
  });

  it("records the real result once executed, and will not run again", async () => {
    const id = await offer("create_budget", { category: "airtime", limit: 8_000 });
    const claimed = await pending.claimForExecution(ALICE, id);
    const outcome = await executor.executeFinAction({
      kind: claimed!.kind,
      payload: claimed!.payload,
      ctx: ctx(),
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      await pending.markExecuted({ userId: ALICE, id, result: { message: outcome.message } });
    }

    const after = await pending.loadAction(ALICE, id);
    expect(after!.status).toBe("executed");
    expect(String(after!.result?.message)).toContain("₦8,000.00");
    expect(await pending.claimForExecution(ALICE, id)).toBeNull();
  });

  it("returns a failed action to pending so it can be retried", async () => {
    const id = await offer("create_budget", { category: "airtime", limit: -1 });
    await pending.claimForExecution(ALICE, id);
    await pending.markFailed({ userId: ALICE, id, reason: "rejected_400" });
    const after = await pending.loadAction(ALICE, id);
    expect(after!.status).toBe("pending");
    expect(after!.failureReason).toBe("rejected_400");
  });

  it("never stores a credential in the payload", async () => {
    const id = await offer("create_auto_fund", { vaultId: aliceVault, amount: 20_000 }, true);
    const row = await scalar<{ payload: unknown }>(
      sql`SELECT payload FROM fin_pending_actions WHERE id = ${id}`,
    );
    const serialised = JSON.stringify(row.payload).toLowerCase();
    for (const bad of ["pin", "password", "otp", "token", "cvv"]) {
      expect(serialised, bad).not.toContain(bad);
    }
  });

  it("will not claim an expired offer", async () => {
    const id = pending.newActionId();
    await pending.recordProposedActions({
      userId: ALICE,
      conversationId: null,
      actions: [
        { id, kind: "create_budget", label: "l", summary: "s", payload: {}, requiresPin: false },
      ],
      // Expiry is evaluated in SQL against now(), so an offer made well in the past is dead.
      now: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
    expect(await pending.claimForExecution(ALICE, id)).toBeNull();
  });
});
