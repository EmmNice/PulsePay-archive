// Daily jobs, anchored to a wall-clock time, executed against a real table.
//
// ## What this is defending
//
// Two jobs were scheduled as `setTimeout(untilNextAnchor, () => { run(); setInterval(run, 24h) })`:
// card maintenance at 02:00, which charges a fee, and the reconciliation close at 23:59, which writes a
// compliance record. That chain is destroyed by every restart and silently re-armed for the following
// day, and nothing anywhere recorded whether a run had ever happened. A service redeployed near its
// anchor can therefore skip the run indefinitely while looking perfectly healthy — the same failure that
// left a customer's Tier 2 approval unapplied for a fortnight, with a 24-hour window instead of an hour.
//
// A plain interval is not the fix. `intervalMs: 24h` measured from the last success drifts by the
// duration of each pass, so a nightly close creeps into the afternoon, and after an outage it runs at
// whatever time it recovered. These jobs care *when* they run: 02:00 keeps fee charging off peak, and
// 23:59 is what makes the close a report on a whole day.
//
// So the properties below are: the anchor decides due-ness, a missed anchor is caught up rather than
// waited out, and it still cannot run twice for the same day.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const client = new PGlite();

vi.mock("../db", () => ({
  get pool() {
    return {
      query: (sql: string, params?: unknown[]) => client.query(sql, params as any[]),
    };
  },
  db: {},
}));

const { CREATE_TABLE_SQL, INDEXES_SQL } = await import("../migrate_scheduled_jobs");
const { claimJob, lastDailyOccurrence } = await import("../cron-utils");
const { dailyReportingPeriod, reportingDay } = await import("../reconciliation/period");

const DAY = 24 * 60 * 60_000;
const JOB = "nightly-close";

beforeAll(async () => {
  await client.exec(CREATE_TABLE_SQL);
  for (const sql of INDEXES_SQL) await client.exec(sql);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM scheduled_job_runs`);
});

afterAll(async () => {
  await client.close();
});

/** Seed the row as having last succeeded at `when`. */
async function seedLastSuccess(when: Date | null) {
  await client.query(
    `INSERT INTO scheduled_job_runs (job_name, interval_ms, last_success_at) VALUES ($1, $2, $3)
     ON CONFLICT (job_name) DO UPDATE SET last_success_at = EXCLUDED.last_success_at`,
    [JOB, String(DAY), when ? when.toISOString() : null],
  );
}

/** Claim exactly as `attemptJob` does for a daily job: anchor computed from `now`. */
function claimDaily(now: Date, anchor = { hour: 23, minute: 59 }) {
  return claimJob(JOB, DAY, DAY, () => now, lastDailyOccurrence(anchor, now));
}

describe("lastDailyOccurrence", () => {
  it("returns today's anchor once it has passed", () => {
    const now = new Date("2026-03-10T23:59:30");
    expect(lastDailyOccurrence({ hour: 23, minute: 59 }, now).toISOString()).toBe(
      new Date("2026-03-10T23:59:00").toISOString(),
    );
  });

  it("returns yesterday's anchor when today's has not arrived", () => {
    // 00:30 is the recovery case: the close that belongs to the 9th is the one still outstanding.
    const now = new Date("2026-03-10T00:30:00");
    expect(lastDailyOccurrence({ hour: 23, minute: 59 }, now).toISOString()).toBe(
      new Date("2026-03-09T23:59:00").toISOString(),
    );
  });

  it("treats the anchor moment itself as already reached", () => {
    // Otherwise a tick landing exactly on 02:00:00.000 would defer a day.
    const now = new Date("2026-03-10T02:00:00.000");
    expect(lastDailyOccurrence({ hour: 2 }, now).toISOString()).toBe(
      new Date("2026-03-10T02:00:00").toISOString(),
    );
  });

  it("defaults the minute to zero", () => {
    const now = new Date("2026-03-10T05:00:00");
    expect(lastDailyOccurrence({ hour: 2 }, now).getMinutes()).toBe(0);
  });

  it("never returns a moment in the future", () => {
    for (const hour of [0, 1, 2, 12, 22, 23]) {
      for (const at of ["2026-03-10T00:00:00", "2026-03-10T13:37:00", "2026-03-10T23:59:59"]) {
        const now = new Date(at);
        expect(lastDailyOccurrence({ hour }, now).getTime()).toBeLessThanOrEqual(now.getTime());
      }
    }
  });
});

describe("a daily job's due-ness comes from its anchor", () => {
  it("runs on the first tick at or after the anchor", async () => {
    await seedLastSuccess(new Date("2026-03-09T23:59:10"));

    const before = await claimDaily(new Date("2026-03-10T23:58:00"));
    expect(before.claimed, "not due — today's 23:59 has not arrived").toBe(false);

    const after = await claimDaily(new Date("2026-03-10T23:59:05"));
    expect(after.claimed, "due — today's anchor has passed and we have not run since").toBe(true);
  });

  it("does not run a second time the same day", async () => {
    await seedLastSuccess(new Date("2026-03-10T23:59:05"));

    // Release the lease the first claim would hold, so only due-ness is under test.
    await client.query(`UPDATE scheduled_job_runs SET running_since = NULL, lease_until = NULL`);

    const again = await claimDaily(new Date("2026-03-10T23:59:40"));
    expect(again.claimed, "already succeeded after today's anchor").toBe(false);
  });

  it("catches up a missed anchor instead of waiting another day", async () => {
    // Down across the 9th's 23:59; the process comes back at 00:30 on the 10th. This is the whole
    // reason for the change: the old timer would have re-armed for the coming 23:59 and lost the day.
    // The last close that did run was the 8th's, so the 9th's is outstanding.
    await seedLastSuccess(new Date("2026-03-08T23:59:05"));

    const recovery = await claimDaily(new Date("2026-03-10T00:30:00"));
    expect(recovery.claimed, "the 9th's close is still outstanding").toBe(true);
  });

  it("does not re-run a close that already happened, after a restart minutes later", async () => {
    // The mirror of the case above, and the reason catch-up is anchored rather than just "run at boot":
    // the 9th's close succeeded at 23:59:02, then the process restarted. Nothing is owed.
    await seedLastSuccess(new Date("2026-03-09T23:59:02"));

    const afterRestart = await claimDaily(new Date("2026-03-10T00:30:00"));
    expect(afterRestart.claimed, "the 9th's close is done and the 10th's anchor is hours away").toBe(
      false,
    );
  });

  it("runs on first boot, having never run", async () => {
    const first = await claimDaily(new Date("2026-03-10T23:59:30"));
    expect(first.claimed).toBe(true);
  });

  it("is still refused while another instance holds the lease", async () => {
    await seedLastSuccess(new Date("2026-03-09T23:59:00"));
    const mine = await claimDaily(new Date("2026-03-10T23:59:10"));
    expect(mine.claimed).toBe(true);

    const theirs = await claimDaily(new Date("2026-03-10T23:59:20"));
    expect(theirs.claimed, "one pass per anchor, across instances").toBe(false);
    if (!theirs.claimed) expect(theirs.reason).toBe("HELD_ELSEWHERE");
  });

  it("does not advance the schedule on a failed attempt", async () => {
    await seedLastSuccess(new Date("2026-03-09T23:59:00"));
    await claimDaily(new Date("2026-03-10T23:59:10"));

    const { finishJob } = await import("../cron-utils");
    await finishJob(JOB, { outcome: "FAILED", durationMs: 10, error: "provider down" });

    const retry = await claimDaily(new Date("2026-03-10T23:59:50"));
    expect(retry.claimed, "a failure released the lease but did not count as the day's run").toBe(true);
  });
});

describe("the close reports on the day its anchor belongs to", () => {
  it("covers the whole calendar day of the anchor", () => {
    const { periodStart, periodEnd } = dailyReportingPeriod(new Date("2026-03-10T23:59:00"));
    expect(periodStart.toISOString()).toBe(new Date("2026-03-10T00:00:00.000").toISOString());
    expect(periodEnd.toISOString()).toBe(new Date("2026-03-10T23:59:59.999").toISOString());
  });

  it("a recovery run after midnight reports the day that ended, not the one that started", () => {
    // The anchor, not the clock, is what the pass is accountable for.
    const recoveredAt = new Date("2026-03-11T00:30:00");
    const anchor = lastDailyOccurrence({ hour: 23, minute: 59 }, recoveredAt);

    expect(reportingDay(anchor)).toBe("2026-03-10");
    expect(reportingDay(recoveredAt), "what deriving the window from the clock would have filed").toBe(
      "2026-03-11",
    );
  });

  it("is bounded at both ends, so a late pass cannot absorb the next day", () => {
    const { periodStart, periodEnd } = dailyReportingPeriod(new Date("2026-03-10T23:59:00"));
    const nextDayRow = new Date("2026-03-11T00:05:00");

    expect(nextDayRow.getTime()).toBeGreaterThan(periodEnd.getTime());
    expect(periodEnd.getTime() - periodStart.getTime()).toBe(DAY - 1);
  });
});
