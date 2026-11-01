import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });
const { rowsOf } = await import("../dbRows.js");
const executeRows = async (q: Parameters<typeof testDb.execute>[0]) => rowsOf(await testDb.execute(q));
vi.mock("../db", () => ({ get db() { return testDb; }, pool: {}, executeRows }));
vi.mock("../db.js", () => ({ get db() { return testDb; }, pool: {}, executeRows }));
// The bank leg calls the provider; here it is a stub whose verdict each test sets.
const external = vi.hoisted(() => ({ calls: 0, next: null as null | (() => Promise<unknown>) }));
vi.mock("../transfers/externalCore.js", () => ({
  executeExternalTransfer: async () => {
    external.calls++;
    if (!external.next) throw new Error("no stub");
    return external.next();
  },
}));
vi.mock("../transfers/externalCore", () => ({
  executeExternalTransfer: async () => {
    external.calls++;
    if (!external.next) throw new Error("no stub");
    return external.next();
  },
}));

const { runDueScheduledTransfers } = await import("../scheduledTransfers/runner.js");
const { validateSchedule, nextRunAfter, RETRY_AFTER_MS } = await import("../scheduledTransfers/policy.js");
const { CREATE_SCHEDULED_TRANSFERS_SQL, CREATE_SCHEDULED_TRANSFER_RUNS_SQL, SCHEDULED_TRANSFER_INDEXES_SQL, SCHEDULED_TRANSFER_UPGRADE_SQL } =
  await import("../migrate_scheduled_transfers.js");

const { users, wallets } = schema;
let adaWallet = 0;
let bolaWallet = 0;

beforeAll(async () => {
  const requireFromDb = createRequire(join(import.meta.dirname, "..", "..", "..", "..", "lib", "db", "package.json"));
  const kit = requireFromDb("drizzle-kit/api") as {
    generateDrizzleJson: (s: unknown) => unknown;
    generateMigration: (a: unknown, b: unknown) => Promise<string[]>;
  };
  for (const st of await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema))) await client.exec(st);
  await client.exec(CREATE_SCHEDULED_TRANSFERS_SQL);
  await client.exec(CREATE_SCHEDULED_TRANSFER_RUNS_SQL);
  for (const ddl of SCHEDULED_TRANSFER_UPGRADE_SQL) await client.exec(ddl);
  for (const ddl of SCHEDULED_TRANSFER_INDEXES_SQL) await client.exec(ddl);
  for (const id of ["ada", "bola"]) await testDb.insert(users).values({ id, email: `${id}@x.co`, firstName: id, kycTier: 3 } as never);
  adaWallet = (await testDb.insert(wallets).values({ userId: "ada", balance: "0.00" }).returning())[0]!.id;
  bolaWallet = (await testDb.insert(wallets).values({ userId: "bola", balance: "0.00" }).returning())[0]!.id;
}, 120_000);

beforeEach(async () => {
  await client.exec(`
    DELETE FROM scheduled_transfer_runs; DELETE FROM scheduled_transfers; DELETE FROM transactions;
    UPDATE users SET is_suspended = false;
  `);
  await setBalances(1000, 0);
  external.calls = 0;
  external.next = null;
});

async function bankSchedule(opts: { amount: number; frequency: string; nextRunAt: Date; day?: number | null }) {
  const [row] = await executeRows(sql`
    INSERT INTO scheduled_transfers (user_id, kind, bank_code, bank_name, account_number, account_name, recipient_name, amount, frequency, execution_day, execution_hour, start_date, next_run_at)
    VALUES ('ada', 'external', '058', 'GTBank', '0123456789', 'Chinaza Okeke', 'Chinaza Okeke', ${opts.amount.toFixed(2)}, ${opts.frequency}, ${opts.day ?? null}, 9, '2026-11-01', ${opts.nextRunAt.toISOString()}::timestamptz)
    RETURNING id
  `);
  return (row as any).id as number;
}

async function setBalances(ada: number, bola: number) {
  await testDb.execute(sql`UPDATE wallets SET balance = ${ada.toFixed(2)} WHERE id = ${adaWallet}`);
  await testDb.execute(sql`UPDATE wallets SET balance = ${bola.toFixed(2)} WHERE id = ${bolaWallet}`);
}

async function balances(): Promise<[number, number]> {
  const rows = await executeRows(sql`SELECT id, balance FROM wallets WHERE id IN (${adaWallet}, ${bolaWallet})`);
  const by = new Map(rows.map((r: any) => [r.id, Number(r.balance)]));
  return [by.get(adaWallet)!, by.get(bolaWallet)!];
}

async function schedule(opts: { amount: number; frequency: string; nextRunAt: Date; day?: number | null; endDate?: string | null; status?: string }) {
  const [row] = await executeRows(sql`
    INSERT INTO scheduled_transfers (user_id, to_user_id, recipient_name, amount, frequency, execution_day, execution_hour, start_date, end_date, next_run_at, status)
    VALUES ('ada', 'bola', 'Bola', ${opts.amount.toFixed(2)}, ${opts.frequency}, ${opts.day ?? null}, 9, '2026-11-01', ${opts.endDate ?? null}::date, ${opts.nextRunAt.toISOString()}::timestamptz, ${opts.status ?? "active"})
    RETURNING id
  `);
  return (row as any).id as number;
}

const getSchedule = async (id: number) => (await executeRows(sql`SELECT * FROM scheduled_transfers WHERE id = ${id}`))[0] as any;
const runsOf = async (id: number) => executeRows(sql`SELECT * FROM scheduled_transfer_runs WHERE schedule_id = ${id} ORDER BY id`) as Promise<any[]>;

// 2026-11-02 09:00 Lagos = 08:00 UTC.
const DUE = new Date("2026-11-02T08:00:00.000Z");

describe("a due payment", () => {
  it("is paid once, through the normal transfer rules, and the schedule moves to its next date", async () => {
    const id = await schedule({ amount: 250, frequency: "daily", nextRunAt: DUE });
    const out = await runDueScheduledTransfers(new Date(DUE.getTime() + 60_000));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ status: "succeeded", amount: 250, scheduleFinished: false });
    expect(await balances()).toEqual([750, 250]);

    const s = await getSchedule(id);
    expect(new Date(s.next_run_at).toISOString()).toBe("2026-11-03T08:00:00.000Z");
    expect(s.runs_succeeded).toBe(1);
    expect(s.status).toBe("active");
    const runs = await runsOf(id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("succeeded");
    expect(runs[0].transaction_id).toBeTruthy();
  });

  it("is never paid twice, however often the runner ticks", async () => {
    await schedule({ amount: 100, frequency: "daily", nextRunAt: DUE });
    const at = new Date(DUE.getTime() + 60_000);
    await runDueScheduledTransfers(at);
    await runDueScheduledTransfers(at);
    await Promise.all([runDueScheduledTransfers(at), runDueScheduledTransfers(at)]);
    expect(await balances()).toEqual([900, 100]);
  });

  it("a one-off payment completes after it is paid", async () => {
    const id = await schedule({ amount: 50, frequency: "once", nextRunAt: DUE });
    const out = await runDueScheduledTransfers(new Date(DUE.getTime() + 1000));
    expect(out[0]).toMatchObject({ status: "succeeded", scheduleFinished: true });
    const s = await getSchedule(id);
    expect(s.status).toBe("completed");
    expect(s.next_run_at).toBeNull();
  });

  it("stops after the end date", async () => {
    const id = await schedule({ amount: 10, frequency: "daily", nextRunAt: DUE, endDate: "2026-11-02" });
    const out = await runDueScheduledTransfers(new Date(DUE.getTime() + 1000));
    expect(out[0]!.scheduleFinished).toBe(true);
    expect((await getSchedule(id)).status).toBe("completed");
  });
});

describe("a payment that cannot be made", () => {
  it("moves no money, retries once after 3 hours when funds are short, then skips to the next date", async () => {
    await setBalances(20, 0);
    const id = await schedule({ amount: 500, frequency: "weekly", day: 1, nextRunAt: DUE });
    const first = await runDueScheduledTransfers(new Date(DUE.getTime() + 1000));
    expect(first[0]).toMatchObject({ status: "retrying" });
    expect(await balances()).toEqual([20, 0]);
    let s = await getSchedule(id);
    expect(new Date(s.next_run_at).getTime()).toBe(DUE.getTime() + 1000 + RETRY_AFTER_MS);

    const second = await runDueScheduledTransfers(new Date(DUE.getTime() + 1000 + RETRY_AFTER_MS + 1000));
    expect(second[0]).toMatchObject({ status: "skipped" });
    expect(await balances()).toEqual([20, 0]);
    s = await getSchedule(id);
    expect(new Date(s.next_run_at).toISOString()).toBe("2026-11-09T08:00:00.000Z");
    expect(s.retrying_for).toBeNull();
    expect((await runsOf(id)).map((r) => r.status)).toEqual(["retrying", "skipped"]);
  });

  it("a retry that succeeds pays the original occurrence once", async () => {
    await setBalances(20, 0);
    const id = await schedule({ amount: 500, frequency: "weekly", day: 1, nextRunAt: DUE });
    await runDueScheduledTransfers(new Date(DUE.getTime() + 1000));
    await setBalances(600, 0);
    const out = await runDueScheduledTransfers(new Date(DUE.getTime() + RETRY_AFTER_MS + 5000));
    expect(out[0]).toMatchObject({ status: "succeeded" });
    expect(await balances()).toEqual([100, 500]);
    const runs = await runsOf(id);
    expect(runs.map((r) => [r.attempt, r.status])).toEqual([[1, "retrying"], [2, "succeeded"]]);
    expect(runs[0].occurrence_key).toBe(runs[1].occurrence_key);
  });

  it("is skipped, not paid late, when the server was down for hours", async () => {
    const id = await schedule({ amount: 100, frequency: "daily", nextRunAt: DUE });
    const out = await runDueScheduledTransfers(new Date(DUE.getTime() + 13 * 60 * 60 * 1000));
    expect(out[0]).toMatchObject({ status: "skipped" });
    expect(await balances()).toEqual([1000, 0]);
    expect((await getSchedule(id)).status).toBe("active");
  });

  it("is skipped for a suspended customer", async () => {
    await testDb.execute(sql`UPDATE users SET is_suspended = true WHERE id = 'ada'`);
    await schedule({ amount: 100, frequency: "daily", nextRunAt: DUE });
    const out = await runDueScheduledTransfers(new Date(DUE.getTime() + 1000));
    expect(out[0]).toMatchObject({ status: "skipped" });
    expect(await balances()).toEqual([1000, 0]);
  });

  it("waits, untouched, while transfers are switched off", async () => {
    const id = await schedule({ amount: 100, frequency: "daily", nextRunAt: DUE });
    await testDb.execute(sql`INSERT INTO bank_controls (key, value) VALUES ('transfers_enabled', 'false') ON CONFLICT (key) DO UPDATE SET value = 'false'`);
    try {
      expect(await runDueScheduledTransfers(new Date(DUE.getTime() + 1000))).toEqual([]);
      expect(await runsOf(id)).toEqual([]);
      expect(new Date((await getSchedule(id)).next_run_at).getTime()).toBe(DUE.getTime());
    } finally {
      await testDb.execute(sql`DELETE FROM bank_controls WHERE key = 'transfers_enabled'`);
    }
  });

  it("does nothing for a paused schedule or one not yet due", async () => {
    await schedule({ amount: 100, frequency: "daily", nextRunAt: DUE, status: "paused" });
    await schedule({ amount: 100, frequency: "daily", nextRunAt: new Date(DUE.getTime() + 60 * 60 * 1000) });
    expect(await runDueScheduledTransfers(new Date(DUE.getTime() + 1000))).toEqual([]);
    expect(await balances()).toEqual([1000, 0]);
  });
});

describe("a scheduled bank transfer", () => {
  const sent = (settled: string) => async () => ({
    transfer: { id: 9, publicReference: "PP-TX-123" }, settled, fee: 25, feeType: "standard", total: 1025, ledgerTxId: 77, ledgerRowReference: null,
  });

  it("is dispatched once, recorded, and the schedule moves on", async () => {
    external.next = sent("pending");
    const id = await bankSchedule({ amount: 1000, frequency: "monthly", day: 2, nextRunAt: DUE });
    const at = new Date(DUE.getTime() + 1000);
    const out = await runDueScheduledTransfers(at);
    await runDueScheduledTransfers(at);
    expect(external.calls).toBe(1);
    expect(out[0]).toMatchObject({ status: "succeeded", kind: "external", reference: "PP-TX-123" });
    const runs = await runsOf(id);
    expect(runs.map((r) => r.status)).toEqual(["succeeded"]);
    const s = await getSchedule(id);
    expect(new Date(s.next_run_at).toISOString()).toBe("2026-12-02T08:00:00.000Z");
    expect(s.runs_succeeded).toBe(1);
  });

  it("records a refused payout as failed (its money is returned by the transfer path)", async () => {
    external.next = sent("failed");
    const id = await bankSchedule({ amount: 1000, frequency: "monthly", day: 2, nextRunAt: DUE });
    const out = await runDueScheduledTransfers(new Date(DUE.getTime() + 1000));
    expect(out[0]).toMatchObject({ status: "skipped" });
    expect((await runsOf(id)).map((r) => r.status)).toEqual(["failed"]);
  });

  it("retries once after 3 hours when the wallet is short, without moving money", async () => {
    external.next = async () => { throw new Error("Insufficient balance. You need ₦1,025"); };
    const id = await bankSchedule({ amount: 1000, frequency: "monthly", day: 2, nextRunAt: DUE });
    const at = new Date(DUE.getTime() + 1000);
    const out = await runDueScheduledTransfers(at);
    expect(out[0]).toMatchObject({ status: "retrying" });
    const s = await getSchedule(id);
    expect(new Date(s.next_run_at).getTime()).toBe(at.getTime() + RETRY_AFTER_MS);
    expect(new Date(s.retrying_for).getTime()).toBe(DUE.getTime());
    expect((await runsOf(id)).map((r) => r.status)).toEqual(["retrying"]);
  });
});

describe("validateSchedule", () => {
  it("runs a yearly payment on the same date each year, at any chosen minute", async () => {
    const { nextRunAfter } = await import("../scheduledTransfers/policy.js");
    const v = validateSchedule({ amount: 100, frequency: "yearly", startDate: "2026-12-25", executionHour: 7, executionMinute: 45 }, new Date("2026-10-28T12:00:00Z"));
    expect(v.ok && v.schedule.firstRunAt.toISOString()).toBe("2026-12-25T06:45:00.000Z");
    const next = nextRunAfter({ frequency: "yearly", executionDay: null, executionHour: 7, executionMinute: 45, endDate: null }, new Date("2026-12-25T06:45:00.000Z"));
    expect(next!.toISOString()).toBe("2027-12-25T06:45:00.000Z");
    const feb = validateSchedule({ amount: 100, frequency: "yearly", startDate: "2028-02-29" }, new Date("2026-10-28T12:00:00Z"));
    expect(feb.ok).toBe(false);
  });

  const now = new Date("2026-10-28T12:00:00.000Z");

  it("puts a one-off on its date at the chosen Lagos hour", () => {
    const v = validateSchedule({ amount: 5000, frequency: "once", startDate: "2026-11-02", executionHour: 9 }, now);
    expect(v.ok && v.schedule.firstRunAt.toISOString()).toBe("2026-11-02T08:00:00.000Z");
  });

  it("starts a weekly schedule on the start date's weekday, and a monthly one on its day", () => {
    const w = validateSchedule({ amount: 100, frequency: "weekly", startDate: "2026-11-04" }, now);
    expect(w.ok && [w.schedule.executionDay, w.schedule.firstRunAt.toISOString()]).toEqual([3, "2026-11-04T08:00:00.000Z"]);
    const m = validateSchedule({ amount: 100, frequency: "monthly", startDate: "2026-11-25" }, now);
    expect(m.ok && [m.schedule.executionDay, m.schedule.firstRunAt.toISOString()]).toEqual([25, "2026-11-25T08:00:00.000Z"]);
  });

  it("accepts the 29th to 31st monthly and runs on a short month's last day", () => {
    const v = validateSchedule({ amount: 100, frequency: "monthly", startDate: "2027-01-31", executionHour: 9 } as never, now);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.schedule.executionDay).toBe(31);
    // 31 Jan 2027 → 28 Feb 2027 (not a leap year) → 31 Mar 2027.
    const feb = nextRunAfter(v.schedule, v.schedule.firstRunAt)!;
    expect(feb.toISOString()).toBe("2027-02-28T08:00:00.000Z");
    const mar = nextRunAfter(v.schedule, feb)!;
    expect(mar.toISOString()).toBe("2027-03-31T08:00:00.000Z");
  });

  it("runs a yearly 29 February on the 28th in ordinary years", () => {
    const v = validateSchedule({ amount: 100, frequency: "yearly", startDate: "2027-02-28", executionHour: 9 } as never, now);
    expect(v.ok).toBe(true);
    const leap = { frequency: "yearly" as const, executionDay: 29, executionHour: 9, executionMinute: 0, endDate: null };
    const next = nextRunAfter(leap, new Date("2028-02-29T08:00:00.000Z"))!;
    expect(next.toISOString()).toBe("2029-02-28T08:00:00.000Z");
  });

  it("refuses what it cannot honour", () => {
    const bad = (input: Record<string, unknown>) => {
      const v = validateSchedule(input as never, now);
      return v.ok ? null : v.message;
    };
    expect(bad({ amount: 5, frequency: "daily", startDate: "2026-11-01" })).toMatch(/minimum/);
    expect(bad({ amount: 10.555, frequency: "daily", startDate: "2026-11-01" })).toMatch(/two decimal/);
    expect(bad({ amount: 100, frequency: "hourly", startDate: "2026-11-01" })).toMatch(/once, daily/);
    expect(bad({ amount: 100, frequency: "once", startDate: "2026-10-28", executionHour: 9 })).toMatch(/future/);
    expect(bad({ amount: 100, frequency: "daily", startDate: "2026-11-05", endDate: "2026-11-01" })).toMatch(/after the start/);
    expect(bad({ amount: 100, frequency: "once", startDate: "2026-11-05", endDate: "2026-12-01" })).toMatch(/no end date/);
    expect(bad({ amount: 100, frequency: "daily", startDate: "2028-01-01" })).toMatch(/within a year/);
    expect(bad({ amount: 100, frequency: "daily", startDate: "2026-02-30" })).toMatch(/valid start/);
  });
});
