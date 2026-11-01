import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({ get db() { return testDb; }, pool: {} }));

const flags = await import("../admin/activityFlags");
type CreateFlagInput = import("../admin/activityFlags").CreateFlagInput;
const { ACTIVITY_FLAG_MIGRATION_STATEMENTS } = await import("../migrate_activity_flags");

const exec = testDb as any;
const events = async (flagId: number) =>
  (await testDb.execute(sql`SELECT from_status, to_status FROM activity_flag_events WHERE flag_id = ${flagId} ORDER BY id`)).rows;

beforeAll(async () => {
  // Tables and indexes only; the plpgsql append-only triggers are asserted separately by string.
  for (const stmt of ACTIVITY_FLAG_MIGRATION_STATEMENTS) {
    if (/^\s*CREATE TABLE|^\s*CREATE INDEX/.test(stmt)) await client.exec(stmt);
  }
});
beforeEach(async () => {
  await client.exec(`DELETE FROM activity_flag_events; DELETE FROM activity_flags;`);
});
afterAll(async () => { await client.close(); });

const raise = (over: Partial<CreateFlagInput> = {}) =>
  flags.createFlag(
    {
      subjectType: "CUSTOMER",
      subjectId: "user-1",
      category: "SUSPECTED_FRAUD",
      reason: "Multiple failed card attempts then a large transfer.",
      queue: "COMPLIANCE",
      actorStaffId: "PP-SUP-1",
      actorName: "Support One",
      ...over,
    },
    exec,
  );

describe("a Support-raised flag runs a reviewed lifecycle", () => {
  it("is created PENDING with a reference and an opening event", async () => {
    const flag = await raise();
    expect(flag.status).toBe("PENDING");
    expect(flag.reference).toMatch(/^FLG-/);
    expect(flag.raisedByStaffId).toBe("PP-SUP-1");
    expect(await events(flag.id)).toEqual([{ from_status: null, to_status: "PENDING" }]);
  });

  it("goes PENDING -> UNDER_REVIEW -> APPROVED, recording each transition", async () => {
    const flag = await raise();
    const claimed = await flags.claimFlag({ id: flag.id, actorStaffId: "PP-CMP-9", actorName: "Comp Nine" }, exec);
    expect(claimed.ok && claimed.flag.status).toBe("UNDER_REVIEW");
    const decided = await flags.decideFlag({ id: flag.id, decision: "APPROVED", note: "Confirmed", actorStaffId: "PP-CMP-9" }, exec);
    expect(decided.ok && decided.flag.status).toBe("APPROVED");
    expect(decided.ok && decided.flag.outcome).toBe("APPROVED");
    expect(await events(flag.id)).toEqual([
      { from_status: null, to_status: "PENDING" },
      { from_status: "PENDING", to_status: "UNDER_REVIEW" },
      { from_status: "UNDER_REVIEW", to_status: "APPROVED" },
    ]);
  });

  it("supports a REJECTED outcome too", async () => {
    const flag = await raise();
    await flags.claimFlag({ id: flag.id, actorStaffId: "PP-RISK-2" }, exec);
    const decided = await flags.decideFlag({ id: flag.id, decision: "REJECTED", note: "No basis", actorStaffId: "PP-RISK-2" }, exec);
    expect(decided.ok && decided.flag.status).toBe("REJECTED");
  });
});

describe("transitions are guarded against races and out-of-order moves", () => {
  it("cannot be decided before it is claimed", async () => {
    const flag = await raise();
    const r = await flags.decideFlag({ id: flag.id, decision: "APPROVED", note: "too early", actorStaffId: "x" }, exec);
    expect(r.ok).toBe(false);
    if (!r.ok) expect([r.reason, r.status]).toEqual(["invalid_state", "PENDING"]);
  });

  it("cannot be claimed twice", async () => {
    const flag = await raise();
    expect((await flags.claimFlag({ id: flag.id, actorStaffId: "a" }, exec)).ok).toBe(true);
    const second = await flags.claimFlag({ id: flag.id, actorStaffId: "b" }, exec);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.status).toBe("UNDER_REVIEW");
  });

  it("cannot be decided twice", async () => {
    const flag = await raise();
    await flags.claimFlag({ id: flag.id, actorStaffId: "a" }, exec);
    expect((await flags.decideFlag({ id: flag.id, decision: "APPROVED", note: "ok", actorStaffId: "a" }, exec)).ok).toBe(true);
    const again = await flags.decideFlag({ id: flag.id, decision: "REJECTED", note: "flip", actorStaffId: "a" }, exec);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.status).toBe("APPROVED");
  });

  it("reports not_found for an unknown id", async () => {
    const r = await flags.claimFlag({ id: 999999, actorStaffId: "a" }, exec);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not_found");
  });
});

describe("listing", () => {
  it("filters to one raiser's flags, newest first", async () => {
    const a = await raise({ actorStaffId: "PP-SUP-A" });
    await raise({ actorStaffId: "PP-SUP-B" });
    const a2 = await raise({ actorStaffId: "PP-SUP-A" });
    const mine = await flags.listFlags({ raisedByStaffId: "PP-SUP-A" }, exec);
    expect(mine.map((f) => f.id)).toEqual([a2.id, a.id]);
  });

  it("filters by status and queue", async () => {
    const f = await raise({ queue: "RISK" });
    await flags.claimFlag({ id: f.id, actorStaffId: "r" }, exec);
    expect((await flags.listFlags({ status: "UNDER_REVIEW" }, exec)).length).toBe(1);
    expect((await flags.listFlags({ queue: "COMPLIANCE" }, exec)).length).toBe(0);
  });
});

describe("the review timeline is append-only and the migration is wired in", () => {
  const migration = fs.readFileSync(path.resolve(__dirname, "..", "migrate_activity_flags.ts"), "utf8");
  const appTs = fs.readFileSync(path.resolve(__dirname, "..", "app.ts"), "utf8");

  it("protects activity_flag_events with UPDATE/DELETE and TRUNCATE guards", () => {
    expect(migration).toContain("CREATE TRIGGER activity_flag_events_append_only");
    expect(migration).toContain("BEFORE UPDATE OR DELETE ON activity_flag_events");
    expect(migration).toContain("CREATE TRIGGER activity_flag_events_no_truncate");
    expect(migration).toContain("BEFORE TRUNCATE ON activity_flag_events");
  });

  it("runs on boot", () => {
    expect(appTs).toContain("runActivityFlagsMigration");
  });
});
