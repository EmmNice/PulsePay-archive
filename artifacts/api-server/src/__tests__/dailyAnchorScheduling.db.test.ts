// Daily jobs, anchored to a wall-clock time in Nigeria, executed against a real table.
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
// whatever time it recovered. These jobs care *when* they run.
//
// And *whose* clock. The anchors came from `setHours`, which is the server's timezone — UTC on this
// host — so the close cut the Nigerian day at 00:59 WAT and counted the first hour of each day against
// the previous one. The anchors are now explicit `Africa/Lagos`, and all the instants below are UTC, one
// hour behind the Nigerian wall clock they represent.
//
// Properties: the anchor decides due-ness, a missed anchor is caught up rather than waited out, and it
// still cannot run twice for the same business day.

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
/** 02:00 in Lagos — 01:00 UTC the same date. */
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
    // The old behaviour fired at 23:59 UTC. By then the Nigerian close is an hour old and done.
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
    // Down across the 27th's 23:59 WAT; back at 00:30 WAT on the 29th — i.e. 23:30 UTC on the 28th.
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
    // The mirror of the case above, and the reason catch-up is anchored rather than just "run at boot":
    // the 28th's close succeeded at 23:59:02 WAT, then the process restarted. Nothing is owed.
    await seedLastSuccess(new Date("2026-09-28T22:59:02Z"));
    await releaseLease();

    const afterRestart = await claimDaily(new Date("2026-09-28T23:30:00Z"));
    expect(afterRestart.claimed, "the 28th's close is done and the 29th's anchor is hours away").toBe(
      false,
    );
  });

  it("runs once, not once per restart, when a process cycles repeatedly before the anchor", async () => {
    // Boot loops used to mean a boot-run job fired on every crash. Due-ness is persisted, so the
    // schedule is unaffected by how many times the process came up.
    await seedLastSuccess(new Date("2026-09-27T22:59:00Z"));

    const first = await claimDaily(new Date("2026-09-28T22:59:05Z"));
    expect(first.claimed).toBe(true);
    await finishJob(JOB, { outcome: "SUCCESS", durationMs: 12 });

    // `finishJob` stamps `last_success_at` from the database's own clock, which a test cannot move.
    // Re-stamp it at the simulated instant so the restarts below are measured against the same
    // simulated timeline as the anchor. The lease was already cleared by the SUCCESS above.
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

    // 00:05 WAT on the 29th — inside the old unbounded window, outside this one.
    expect(new Date("2026-09-28T23:05:00Z").getTime()).toBeGreaterThan(periodEnd.getTime());
    expect(periodEnd.getTime() - periodStart.getTime()).toBe(DAY - 1);
  });
});
