// Daily jobs anchored to Africa/Lagos wall-clock time, run against a real table: card maintenance
// at 02:00 (charges a fee) and the reconciliation close at 23:59 (a compliance record).
// The anchor decides due-ness, a missed anchor is caught up after a restart, and a job never runs
// twice for one business day. A plain 24h interval would drift by each pass's duration.
// All instants below are UTC, one hour behind Lagos.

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
const { claimJob, finishJob, lastDailyOccurrence } = await import("../cron-utils");
const { BUSINESS_TIMEZONE, zonedDayString } = await import("../time/businessDay");
const { dailyReportingPeriod } = await import("../reconciliation/period");

const DAY = 24 * 60 * 60_000;
const JOB = "nightly-close";

/** 23:59 in Lagos. In UTC that is 22:59 the same date. */
const CLOSE = { hour: 23, minute: 59, timezone: BUSINESS_TIMEZONE };
/** 02:00 in Lagos, 01:00 UTC the same date. */
const MAINTENANCE = { hour: 2, timezone: BUSINESS_TIMEZONE };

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

async function seedLastSuccess(when: Date | null) {
  await client.query(
    `INSERT INTO scheduled_job_runs (job_name, interval_ms, last_success_at) VALUES ($1, $2, $3)
     ON CONFLICT (job_name) DO UPDATE SET last_success_at = EXCLUDED.last_success_at`,
    [JOB, String(DAY), when ? when.toISOString() : null],
  );
}

/** Claim exactly as `attemptJob` does for a daily job: anchor computed from `now`. */
function claimDaily(now: Date, anchor: { hour: number; minute?: number; timezone: string } = CLOSE) {
  return claimJob(JOB, DAY, DAY, () => now, lastDailyOccurrence(anchor, now));
}

const releaseLease = () =>
  client.query(`UPDATE scheduled_job_runs SET running_since = NULL, lease_until = NULL`);

describe("the anchor is Nigerian time, not the server's", () => {
  it("23:59 WAT is due at 22:59 UTC, not at 23:59 UTC", async () => {
    await seedLastSuccess(new Date("2026-09-27T22:59:10Z"));

    const atUtc2258 = await claimDaily(new Date("2026-09-28T22:58:00Z"));
    expect(atUtc2258.claimed, "23:58 WAT — not yet").toBe(false);

    const atUtc2259 = await claimDaily(new Date("2026-09-28T22:59:05Z"));
    expect(atUtc2259.claimed, "23:59 WAT — due").toBe(true);
  });

  it("would already have run by the time a UTC-anchored schedule fired", async () => {
    // A UTC-anchored schedule would fire at 23:59 UTC, an hour after the Lagos close.
    await seedLastSuccess(new Date("2026-09-28T22:59:05Z"));
    await releaseLease();

    const atOldUtcAnchor = await claimDaily(new Date("2026-09-28T23:59:00Z"));
    expect(atOldUtcAnchor.claimed).toBe(false);
  });

  it("card maintenance at 02:00 WAT is due at 01:00 UTC", async () => {
    await seedLastSuccess(new Date("2026-09-27T01:00:30Z"));

    const before = await claimDaily(new Date("2026-09-28T00:59:00Z"), MAINTENANCE);
    expect(before.claimed, "01:59 WAT").toBe(false);

    const after = await claimDaily(new Date("2026-09-28T01:00:10Z"), MAINTENANCE);
    expect(after.claimed, "02:00 WAT").toBe(true);
  });

  it("the anchor it reports is the Nigerian day, across the UTC date boundary", () => {
    // 00:30 WAT on the 29th is 23:30 UTC on the 28th. The close owed is the 28th's.
    const anchor = lastDailyOccurrence(CLOSE, new Date("2026-09-28T23:30:00Z"));
    expect(zonedDayString(anchor, BUSINESS_TIMEZONE)).toBe("2026-09-28");
    expect(dailyReportingPeriod(anchor).reportingDay).toBe("2026-09-28");
  });
});

describe("a daily job's due-ness comes from its anchor", () => {
  it("runs on the first tick at or after the anchor", async () => {
    await seedLastSuccess(new Date("2026-09-27T22:59:10Z"));
    const due = await claimDaily(new Date("2026-09-28T22:59:05Z"));
    expect(due.claimed).toBe(true);
  });

  it("does not run a second time the same business day", async () => {
    await seedLastSuccess(new Date("2026-09-28T22:59:05Z"));
    await releaseLease();

    const again = await claimDaily(new Date("2026-09-28T23:30:00Z"));
    expect(again.claimed, "already succeeded after today's anchor").toBe(false);
  });

  it("runs on first boot, having never run", async () => {
    const first = await claimDaily(new Date("2026-09-28T22:59:30Z"));
    expect(first.claimed).toBe(true);
  });

  it("is still refused while another instance holds the lease", async () => {
    await seedLastSuccess(new Date("2026-09-27T22:59:00Z"));
    const mine = await claimDaily(new Date("2026-09-28T22:59:10Z"));
    expect(mine.claimed).toBe(true);

    const theirs = await claimDaily(new Date("2026-09-28T22:59:20Z"));
    expect(theirs.claimed, "one pass per anchor, across instances").toBe(false);
    if (!theirs.claimed) expect(theirs.reason).toBe("HELD_ELSEWHERE");
  });

  it("does not advance the schedule on a failed attempt", async () => {
    await seedLastSuccess(new Date("2026-09-27T22:59:00Z"));
    await claimDaily(new Date("2026-09-28T22:59:10Z"));

    await finishJob(JOB, { outcome: "FAILED", durationMs: 10, error: "provider down" });

    const retry = await claimDaily(new Date("2026-09-28T22:59:50Z"));
    expect(retry.claimed, "a failure released the lease but did not count as the day's run").toBe(true);
  });
});

describe("catch-up after a restart", () => {
  it("recovers a missed anchor instead of waiting another day", async () => {
    // Down across the 27th's 23:59 WAT; back at 00:30 WAT on the 29th (23:30 UTC on the 28th).
    // The last close that ran was the 26th's, so the 28th's is outstanding.
    await seedLastSuccess(new Date("2026-09-26T22:59:05Z"));

    const recovery = await claimDaily(new Date("2026-09-28T23:30:00Z"));
    expect(recovery.claimed).toBe(true);
  });

  it("recovers at any hour of the following Nigerian day, not only near the anchor", async () => {
    await seedLastSuccess(new Date("2026-09-26T22:59:05Z"));

    // 10:00 WAT on the 28th. The 27th's close is owed and should go out now, not in fourteen hours.
    const midMorning = await claimDaily(new Date("2026-09-28T09:00:00Z"));
    expect(midMorning.claimed).toBe(true);

    const anchor = lastDailyOccurrence(CLOSE, new Date("2026-09-28T09:00:00Z"));
    expect(dailyReportingPeriod(anchor).reportingDay, "and reports the day that ended").toBe("2026-09-27");
  });

  it("does not re-run a close that already happened, after a restart minutes later", async () => {
    // Catch-up is anchored, not "run at boot": the 28th's close succeeded at 23:59:02 WAT, then the
    // process restarted, so nothing is owed.
    await seedLastSuccess(new Date("2026-09-28T22:59:02Z"));
    await releaseLease();

    const afterRestart = await claimDaily(new Date("2026-09-28T23:30:00Z"));
    expect(afterRestart.claimed, "the 28th's close is done and the 29th's anchor is hours away").toBe(
      false,
    );
  });

  it("runs once, not once per restart, when a process cycles repeatedly before the anchor", async () => {
    // Due-ness is persisted, so restarts do not cause extra runs.
    await seedLastSuccess(new Date("2026-09-27T22:59:00Z"));

    const first = await claimDaily(new Date("2026-09-28T22:59:05Z"));
    expect(first.claimed).toBe(true);
    await finishJob(JOB, { outcome: "SUCCESS", durationMs: 12 });

    // `finishJob` stamps `last_success_at` with the database clock, so re-stamp it at the simulated
    // instant. The SUCCESS above already cleared the lease.
    await seedLastSuccess(new Date("2026-09-28T22:59:06Z"));

    for (const at of ["2026-09-28T22:59:30Z", "2026-09-28T23:10:00Z", "2026-09-29T05:00:00Z"]) {
      const retry = await claimDaily(new Date(at));
      expect(retry.claimed, `restart at ${at} must not re-run the day`).toBe(false);
    }

    // ...and the next Nigerian close still goes out on time.
    const tomorrow = await claimDaily(new Date("2026-09-29T22:59:05Z"));
    expect(tomorrow.claimed).toBe(true);
  });
});

describe("the close reports on the business day its anchor belongs to", () => {
  it("covers the Nigerian calendar day as UTC instants", () => {
    const anchor = lastDailyOccurrence(CLOSE, new Date("2026-09-28T22:59:00Z"));
    const { periodStart, periodEnd, reportingDay } = dailyReportingPeriod(anchor);

    expect(reportingDay).toBe("2026-09-28");
    expect(periodStart.toISOString()).toBe("2026-09-27T23:00:00.000Z");
    expect(periodEnd.toISOString()).toBe("2026-09-28T22:59:59.999Z");
  });

  it("a recovery run reports the day that ended, not the one that started", () => {
    const recoveredAt = new Date("2026-09-28T23:30:00Z"); // 00:30 WAT on the 29th
    const anchor = lastDailyOccurrence(CLOSE, recoveredAt);

    expect(dailyReportingPeriod(anchor).reportingDay).toBe("2026-09-28");
    expect(
      dailyReportingPeriod(recoveredAt).reportingDay,
      "what deriving the window from the clock would have filed",
    ).toBe("2026-09-29");
  });

  it("is bounded at both ends, so a late pass cannot absorb the next day", () => {
    const anchor = lastDailyOccurrence(CLOSE, new Date("2026-09-28T22:59:00Z"));
    const { periodStart, periodEnd } = dailyReportingPeriod(anchor);

    // 00:05 WAT on the 29th falls outside the period.
    expect(new Date("2026-09-28T23:05:00Z").getTime()).toBeGreaterThan(periodEnd.getTime());
    expect(periodEnd.getTime() - periodStart.getTime()).toBe(DAY - 1);
  });
});
